use std::{any::Any, fmt::Debug, pin::Pin};

use anyhow::Result;
use bincode::{Decode, Encode};
use futures::Future;
use tracing::Span;
use turbo_bincode::{AnyDecodeFn, AnyEncodeFn, new_hash_encoder};
use turbo_tasks_hash::DeterministicHasher;

#[cfg(feature = "task_dirty_cause")]
use crate::TaskDirtyCause;
use crate::{
    InputResolution, RawVc, TaskExecutionReason, TaskInput, TaskPersistence, TaskPriority,
    dyn_task_inputs::{
        DynTaskInputs, DynTaskInputsStorage, HeapDynTaskInputsStorage, StackDynTaskInputsStorage,
        any_as_encode,
    },
    macro_helpers::into_task_fn,
    registry::{RegistryType, impl_ptr_identity},
    task::{TaskFn, TaskFnInputs, function::NativeTaskFuture},
};

type ResolveFuture<'a> = Pin<Box<dyn Future<Output = Result<Box<dyn DynTaskInputs>>> + Send + 'a>>;
type ResolveFunctor = for<'a> fn(&'a dyn DynTaskInputs) -> ResolveFuture<'a>;

/// Filters out arguments that aren't used by the function body, returning the post-filter args
/// together with the precomputed [`InputResolution`] for those filtered args. Fusing the two
/// operations into one functor lets LLVM monomorphize and constant-fold them together, avoiding a
/// second indirect call.
type FilterOwnedArgsFunctor =
    for<'a> fn(&'a mut dyn DynTaskInputsStorage) -> (InputResolution, HeapDynTaskInputsStorage);
type FilterAndResolveFunctor = ResolveFunctor;

/// Function pointer that encodes a task argument directly to a hasher.
///
/// This allows computing hashes of task arguments without intermediate buffer allocation.
type AnyHashEncodeFn = fn(&dyn Any, &mut dyn DeterministicHasher);

pub struct ArgMeta {
    // TODO: This should be an `Option` with `None` for transient tasks. We can skip some codegen.
    pub bincode: (AnyEncodeFn, AnyDecodeFn<Box<dyn DynTaskInputs>>),
    /// Encodes the argument directly to a hasher, avoiding buffer allocation.
    /// Uses the same encoding logic as bincode but writes to a [`DeterministicHasher`].
    pub hash_encode: AnyHashEncodeFn,
    resolve: ResolveFunctor,
    /// Used for trait methods to filter out unused arguments. `None` when all arguments are used
    /// (no filtering needed).
    pub(crate) filter_owned: Option<FilterOwnedArgsFunctor>,
    /// Accepts a reference (instead of ownership) of arguments, and does the filtering and
    /// resolution in a single operation. `None` when all arguments are used (no filtering needed),
    /// in which case the caller should use [`resolve`](ArgMeta::resolve) directly.
    //
    // When filtering a `&dyn DynTaskInputs` while running a resolution task, we can't return a
    // filtered `&dyn DynTaskInputs`, we'd be forced to return a `Box<dyn DynTaskInputs>`.
    // However, the next thing we do is resolution, which also accepts a `&dyn DynTaskInputs`
    // and returns a `Box<dyn DynTaskInputs>`. This functor combines the two operations to
    // avoid extra cloning.
    filter_and_resolve: Option<FilterAndResolveFunctor>,
}

impl ArgMeta {
    /// Equivalent to `new`, but with type inference from a function.
    #[doc(hidden)]
    pub const fn new_from<T>(_t: &T) -> Self
    where
        T: TaskFnInputs,
    {
        Self::new::<T::INPUTS>()
    }

    /// Equivalent to `with_filter_trait_call`, but with type inference from a function.
    #[doc(hidden)]
    pub const fn with_filter_trait_call_from<T>(
        _t: &T,
        filter_owned: Option<FilterOwnedArgsFunctor>,
        filter_and_resolve: Option<FilterAndResolveFunctor>,
    ) -> Self
    where
        T: TaskFnInputs,
    {
        Self::with_filter_trait_call::<T::INPUTS>(filter_owned, filter_and_resolve)
    }

    pub const fn new<T>() -> Self
    where
        T: TaskInput + Encode + Decode<()> + 'static,
    {
        Self::with_filter_trait_call::<T>(None, None)
    }

    pub const fn with_filter_trait_call<T>(
        filter_owned: Option<FilterOwnedArgsFunctor>,
        filter_and_resolve: Option<FilterAndResolveFunctor>,
    ) -> Self
    where
        T: TaskInput + Encode + Decode<()> + 'static,
    {
        Self {
            bincode: (
                |this, enc| {
                    T::encode(any_as_encode::<T>(this), enc)?;
                    Ok(())
                },
                |dec| {
                    let val = T::decode(dec)?;
                    Ok(Box::new(val))
                },
            ),
            hash_encode: |this, hasher| {
                let mut encoder = new_hash_encoder(hasher);
                T::encode(any_as_encode::<T>(this), &mut encoder)
                    .expect("encoding to hasher should not fail");
            },
            resolve: if T::MAY_NEED_RESOLVE {
                resolve_functor_impl::<T>
            } else {
                clone_resolve_functor_impl::<T>
            },
            filter_owned,
            filter_and_resolve,
        }
    }

    pub async fn resolve(&self, value: &dyn DynTaskInputs) -> Result<Box<dyn DynTaskInputs>> {
        (self.resolve)(value).await
    }

    pub async fn filter_and_resolve(
        &self,
        args: &dyn DynTaskInputs,
    ) -> Result<Box<dyn DynTaskInputs>> {
        if let Some(filter_and_resolve) = self.filter_and_resolve {
            (filter_and_resolve)(args).await
        } else {
            (self.resolve)(args).await
        }
    }
}

fn resolve_functor_impl<T: DynTaskInputs + TaskInput>(
    value: &dyn DynTaskInputs,
) -> ResolveFuture<'_> {
    Box::pin(async move {
        let value = downcast_args_ref::<T>(value);
        let resolved = value.resolve_input().await?;
        Ok(Box::new(resolved) as Box<dyn DynTaskInputs>)
    })
}

/// Resolve functor for argument types that can never contain unresolved [`Vc`][crate::Vc]s
/// ([`TaskInput::MAY_NEED_RESOLVE`] is `false`), whose `resolve_input` is therefore a plain clone.
/// It is still reached when only the `this` receiver of a method call needs resolution, so it has
/// to clone the arguments.
fn clone_resolve_functor_impl<T: DynTaskInputs + TaskInput>(
    value: &dyn DynTaskInputs,
) -> ResolveFuture<'_> {
    let value = downcast_args_ref::<T>(value);
    debug_assert!(
        value.is_resolved(),
        "{} sets `TaskInput::MAY_NEED_RESOLVE = false` but is not resolved",
        std::any::type_name::<T>(),
    );
    let value = value.clone();
    Box::pin(std::future::ready(Ok(
        Box::new(value) as Box<dyn DynTaskInputs>
    )))
}

#[cfg(debug_assertions)]
#[inline(never)]
pub fn debug_downcast_args_error_msg(expected: &str, actual: &str) -> String {
    format!("Invalid argument type, expected {expected} got {actual}")
}

pub fn downcast_args_owned<T: DynTaskInputs>(args: Box<dyn DynTaskInputs>) -> Box<T> {
    #[cfg(debug_assertions)]
    let args_type_name = args.dyn_type_name();

    (args as Box<dyn Any>)
        .downcast::<T>()
        .map_err(|_args| {
            #[cfg(debug_assertions)]
            return anyhow::anyhow!(debug_downcast_args_error_msg(
                std::any::type_name::<T>(),
                args_type_name,
            ));
            #[cfg(not(debug_assertions))]
            return anyhow::anyhow!("Invalid argument type");
        })
        .unwrap()
}

pub fn downcast_args_ref<T: DynTaskInputs>(args: &dyn DynTaskInputs) -> &T {
    (args as &dyn Any)
        .downcast_ref::<T>()
        .ok_or_else(|| {
            #[cfg(debug_assertions)]
            return anyhow::anyhow!(debug_downcast_args_error_msg(
                std::any::type_name::<T>(),
                args.dyn_type_name(),
            ));
            #[cfg(not(debug_assertions))]
            return anyhow::anyhow!("Invalid argument type");
        })
        .unwrap()
}

/// Downcast a `&mut dyn DynTaskInputsStorage` to a concrete [`StackDynTaskInputsStorage<T>`] and
/// take the value out, avoiding the intermediate heap allocation that `take_box` +
/// `downcast_args_owned` would require.
pub fn downcast_stack_args_owned<T: DynTaskInputs>(args: &mut dyn DynTaskInputsStorage) -> T {
    args.as_any_mut()
        .downcast_mut::<StackDynTaskInputsStorage<T>>()
        .unwrap_or_else(|| {
            panic!(
                "downcast_stack_args_owned::<{}> called with incorrect StackDynTaskInputsStorage \
                 type",
                std::any::type_name::<T>(),
            )
        })
        .take()
}

/// A native (rust) turbo-tasks function. It's used internally by
/// `#[turbo_tasks::function]`.
pub struct NativeFunction {
    pub(crate) arg_meta: ArgMeta,

    /// The functor that creates a functor from inputs. The inner functor
    /// handles the task execution.
    pub(crate) implementation: &'static dyn TaskFn,

    pub(crate) ty: RegistryType,

    /// Whether this function's tasks should be treated as root nodes in the aggregation graph.
    /// Root tasks start with aggregation number `u32::MAX` on initial creation.
    pub is_root: bool,

    /// Whether this function's tasks are session dependent. Session dependent tasks are
    /// re-executed when restored from persistent cache because they depend on external state
    /// (filesystem, environment, network) that may change between sessions.
    pub is_session_dependent: bool,
}
impl_ptr_identity!(NativeFunction);

impl Debug for NativeFunction {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("NativeFunction")
            .field("name", &self.ty.name)
            .field("global_name", &self.ty.global_name)
            .finish_non_exhaustive()
    }
}

fn default_fn() {
    panic!("Pure virtual function called")
}

/// Sentinel used as placeholder in trait vtables before overrides are applied.
/// A single static (not per-monomorphization) avoids bloating the FUNCTIONS registry.
pub static VTABLE_DEFAULT: NativeFunction = NativeFunction::DEFAULT;

impl NativeFunction {
    #[allow(clippy::declare_interior_mutable_const)] // Interior mutability from RegistryType::id is only written during init
    pub const DEFAULT: NativeFunction = NativeFunction {
        arg_meta: ArgMeta::new::<()>(),
        implementation: &into_task_fn(default_fn) as &dyn TaskFn,
        ty: RegistryType::new::<()>("", ""),
        is_root: false,
        is_session_dependent: false,
    };

    pub const fn new<T: TaskFn>(
        name: &'static str,
        global_name: &'static str,
        arg_meta: ArgMeta,
        implementation: &'static T,
        is_root: bool,
        is_session_dependent: bool,
    ) -> Self {
        Self {
            ty: RegistryType::new::<T>(name, global_name),
            arg_meta,
            implementation,
            is_root,
            is_session_dependent,
        }
    }

    /// Executed the function
    ///
    /// NOTE: this may return a local vc
    pub fn execute(
        &'static self,
        this: Option<RawVc>,
        arg: &dyn DynTaskInputs,
    ) -> NativeTaskFuture {
        match (self.implementation).functor(this, arg) {
            Ok(functor) => functor,
            Err(err) => Box::pin(async { Err(err) }),
        }
    }

    pub fn span(
        &'static self,
        persistence: TaskPersistence,
        reason: TaskExecutionReason,
        priority: TaskPriority,
        #[cfg(feature = "task_dirty_cause")] cause: Option<&TaskDirtyCause>,
    ) -> Span {
        let flags = match persistence {
            TaskPersistence::Persistent => "",
            TaskPersistence::Transient => "transient",
        };
        // `inline_execution` is recorded when a read executed this task on its own thread instead
        // of waiting for a worker: "complete" if it finished there, "partial" if it yielded
        // and was handed to the runtime. It stays unset for a task a worker executed.
        #[cfg(feature = "task_dirty_cause")]
        {
            tracing::trace_span!(
                "turbo_tasks::function",
                name = self.ty.name,
                priority = %priority,
                flags = flags,
                reason = reason.as_str(),
                cause = cause.map(tracing::field::display),
                inline_execution = tracing::field::Empty,
            )
        }
        #[cfg(not(feature = "task_dirty_cause"))]
        {
            tracing::trace_span!(
                "turbo_tasks::function",
                name = self.ty.name,
                priority = %priority,
                flags = flags,
                reason = reason.as_str(),
                inline_execution = tracing::field::Empty,
            )
        }
    }

    pub fn resolve_span(&'static self, priority: TaskPriority) -> Span {
        tracing::trace_span!(
            "turbo_tasks::resolve_call",
            name = self.ty.name,
            priority = %priority,
            inline_execution = tracing::field::Empty,
        )
    }
}
