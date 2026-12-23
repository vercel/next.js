use std::{any::Any, fmt::Debug, pin::Pin};

use anyhow::Result;
use bincode::{Decode, Encode, error::DecodeError};
use futures::Future;
use tracing::Span;
use turbo_bincode::{AnyEncodeFn, TurboBincodeDecoder, new_hash_encoder};
use turbo_tasks_hash::DeterministicHasher;

#[cfg(feature = "task_dirty_cause")]
use crate::TaskDirtyCause;
use crate::{
    InputResolution, RawVc, TaskExecutionReason, TaskInput, TaskPersistence, TaskPriority,
    cached_task_type::{CachedTaskTypeArc, TaskTypeVtables},
    dyn_task_inputs::{
        DynTaskInputs, DynTaskInputsStorage, StackDynTaskInputsStorage, any_as_encode,
    },
    macro_helpers::into_task_fn,
    registry::{RegistryType, impl_ptr_identity},
    task::{TaskFn, TaskFnInputs, function::NativeTaskFuture},
};

/// Called with the resolved arguments by [`ArgMeta::resolve_and_call`] and
/// [`ArgMeta::filter_resolve_and_call`], typically to call the function with them. The arguments
/// stay in typed storage (inside the resolve future), so a cache hit doesn't allocate and a cache
/// miss moves them straight into the new task type.
pub type ResolvedArgsCallback<'a> = &'a (dyn Fn(&mut dyn DynTaskInputsStorage) -> RawVc + Sync);

type ResolveFuture<'a> = Pin<Box<dyn Future<Output = Result<RawVc>> + Send + 'a>>;
type ResolveFunctor =
    for<'a> fn(&'a dyn DynTaskInputs, ResolvedArgsCallback<'a>) -> ResolveFuture<'a>;

/// Called with the filtered arguments and their [`InputResolution`] by the argument filter of a
/// trait method (`ArgMeta::filter_owned`).
pub type FilteredArgsCallback<'a> =
    &'a mut dyn FnMut(InputResolution, &mut dyn DynTaskInputsStorage) -> RawVc;

/// Filters out arguments that aren't used by the function body, and passes the post-filter args
/// (in typed storage on the stack) together with the precomputed [`InputResolution`] for those
/// filtered args to the callback. Fusing the two operations into one functor lets LLVM
/// monomorphize and constant-fold them together, avoiding a second indirect call.
type FilterOwnedArgsFunctor =
    for<'a> fn(&'a mut dyn DynTaskInputsStorage, FilteredArgsCallback<'a>) -> RawVc;
type FilterAndResolveFunctor = ResolveFunctor;
/// Filters out the arguments a `#[turbo_tasks::plain_function]` trait method implementation doesn't
/// use, resolves the remaining ones, and runs the implementation with them in the current task.
type FilterResolveAndExecuteFunctor =
    for<'a> fn(&'static NativeFunction, Option<RawVc>, &'a dyn DynTaskInputs) -> ResolveFuture<'a>;

/// Decodes an argument and moves it into a new task type for the given function and `this`, so
/// the decoded argument is never boxed on its own.
type DecodeTaskTypeFn = for<'a> fn(
    &mut TurboBincodeDecoder<'a>,
    &'static NativeFunction,
    Option<RawVc>,
) -> Result<CachedTaskTypeArc, DecodeError>;

/// Function pointer that encodes a task argument directly to a hasher.
///
/// This allows computing hashes of task arguments without intermediate buffer allocation.
type AnyHashEncodeFn = fn(&dyn Any, &mut dyn DeterministicHasher);

pub struct ArgMeta {
    // TODO: This should be an `Option` with `None` for transient tasks. We can skip some codegen.
    /// Encodes the argument, and decodes it into a new task type.
    pub bincode: (AnyEncodeFn, DecodeTaskTypeFn),
    /// Encodes the argument directly to a hasher, avoiding buffer allocation.
    /// Uses the same encoding logic as bincode but writes to a [`DeterministicHasher`].
    pub hash_encode: AnyHashEncodeFn,
    resolve: ResolveFunctor,
    /// Used for trait methods to filter out unused arguments. `None` when all arguments are used
    /// (no filtering needed).
    pub(crate) filter_owned: Option<FilterOwnedArgsFunctor>,
    /// Accepts a reference (instead of ownership) of arguments, and does the filtering and
    /// resolution in a single operation. `None` when all arguments are used (no filtering needed),
    /// in which case [`filter_resolve_and_call`](ArgMeta::filter_resolve_and_call) uses `resolve`.
    //
    // When filtering a `&dyn DynTaskInputs` while running a resolution task, we can't produce a
    // filtered `&dyn DynTaskInputs` without cloning the kept arguments. However, the next thing
    // we do is resolution, which also accepts a `&dyn DynTaskInputs` and produces new, owned
    // arguments. This functor combines the two operations to avoid extra cloning.
    filter_and_resolve: Option<FilterAndResolveFunctor>,
    /// Used instead of the two filters above for a `#[turbo_tasks::plain_function]` trait method
    /// implementation that doesn't use all of its arguments. Its calls don't create tasks, so it
    /// filters, resolves and executes in one step. `None` when all arguments are used.
    pub(crate) filter_resolve_and_execute: Option<FilterResolveAndExecuteFunctor>,
    /// How a [`CachedTaskType`](crate::cached_task_type::CachedTaskType) accesses an argument of
    /// this function's argument type, which it doesn't store per allocation.
    pub(crate) vtables: TaskTypeVtables,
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

    /// Equivalent to `with_plain_function_filter`, but with type inference from a function.
    #[doc(hidden)]
    pub const fn with_plain_function_filter_from<T>(
        _t: &T,
        filter_resolve_and_execute: FilterResolveAndExecuteFunctor,
    ) -> Self
    where
        T: TaskFnInputs,
    {
        Self::with_plain_function_filter::<T::INPUTS>(filter_resolve_and_execute)
    }

    pub const fn with_plain_function_filter<T>(
        filter_resolve_and_execute: FilterResolveAndExecuteFunctor,
    ) -> Self
    where
        T: TaskInput + Encode + Decode<()> + 'static,
    {
        Self {
            filter_resolve_and_execute: Some(filter_resolve_and_execute),
            ..Self::new::<T>()
        }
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
                |dec, native_fn, this| {
                    let arg = T::decode(dec)?;
                    Ok(CachedTaskTypeArc::new(native_fn, this, arg))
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
            filter_resolve_and_execute: None,
            vtables: TaskTypeVtables::new::<T>(),
        }
    }

    /// For tests of task types with argument types that aren't task inputs: the argument can't be
    /// encoded, decoded, hash-encoded or resolved.
    #[cfg(test)]
    pub(crate) const fn without_serialization<T: DynTaskInputs>() -> Self {
        Self {
            bincode: (
                |_, _| unimplemented!("not encodable"),
                |_, _, _| unimplemented!("not decodable"),
            ),
            hash_encode: |_, _| unimplemented!("not hash-encodable"),
            resolve: |_, _| unimplemented!("not resolvable"),
            filter_owned: None,
            filter_and_resolve: None,
            filter_resolve_and_execute: None,
            vtables: TaskTypeVtables::new::<T>(),
        }
    }

    /// Resolves the arguments and passes the resolved arguments to `call`.
    pub async fn resolve_and_call(
        &self,
        value: &dyn DynTaskInputs,
        call: ResolvedArgsCallback<'_>,
    ) -> Result<RawVc> {
        (self.resolve)(value, call).await
    }

    /// Filters out unused arguments (for trait methods), resolves the remaining ones, and passes
    /// them to `call`.
    pub async fn filter_resolve_and_call(
        &self,
        args: &dyn DynTaskInputs,
        call: ResolvedArgsCallback<'_>,
    ) -> Result<RawVc> {
        if let Some(filter_and_resolve) = self.filter_and_resolve {
            (filter_and_resolve)(args, call).await
        } else {
            (self.resolve)(args, call).await
        }
    }
}

fn resolve_functor_impl<'a, T: DynTaskInputs + TaskInput>(
    value: &'a dyn DynTaskInputs,
    call: ResolvedArgsCallback<'a>,
) -> ResolveFuture<'a> {
    Box::pin(async move {
        let value = downcast_args_ref::<T>(value);
        let resolved = value.resolve_input().await?;
        Ok(call(&mut StackDynTaskInputsStorage::new(resolved)))
    })
}

/// Resolve functor for argument types that can never contain unresolved [`Vc`][crate::Vc]s
/// ([`TaskInput::MAY_NEED_RESOLVE`] is `false`), whose `resolve_input` is therefore a plain clone.
/// It is still reached when only the `this` receiver of a method call needs resolution, so it has
/// to clone the arguments.
fn clone_resolve_functor_impl<'a, T: DynTaskInputs + TaskInput>(
    value: &'a dyn DynTaskInputs,
    call: ResolvedArgsCallback<'a>,
) -> ResolveFuture<'a> {
    let value = downcast_args_ref::<T>(value);
    debug_assert!(
        value.is_resolved(),
        "{} sets `TaskInput::MAY_NEED_RESOLVE = false` but is not resolved",
        std::any::type_name::<T>(),
    );
    let value = value.clone();
    Box::pin(std::future::ready(Ok(call(
        &mut StackDynTaskInputsStorage::new(value),
    ))))
}

#[cfg(debug_assertions)]
#[inline(never)]
pub fn debug_downcast_args_error_msg(expected: &str, actual: &str) -> String {
    format!("Invalid argument type, expected {expected} got {actual}")
}

/// The error for an argument of an unexpected type, built by a non-generic, out-of-line function so
/// that the (cold) error path isn't duplicated into every instance of the generic callers.
#[cold]
#[inline(never)]
pub(crate) fn invalid_argument_type_error(
    #[cfg(debug_assertions)] expected: &str,
    #[cfg(debug_assertions)] actual: &str,
) -> anyhow::Error {
    #[cfg(debug_assertions)]
    return anyhow::anyhow!(debug_downcast_args_error_msg(expected, actual));
    #[cfg(not(debug_assertions))]
    return anyhow::anyhow!("Invalid argument type");
}

/// Panics with an [`invalid_argument_type_error`], with the message `Result::unwrap` would use.
#[cold]
#[inline(never)]
#[track_caller]
fn invalid_argument_type_panic(error: anyhow::Error) -> ! {
    // Same message as the `Result::unwrap` this replaces.
    panic!("called `Result::unwrap()` on an `Err` value: {error:?}")
}

pub fn downcast_args_owned<T: DynTaskInputs>(args: Box<dyn DynTaskInputs>) -> Box<T> {
    #[cfg(debug_assertions)]
    let args_type_name = args.dyn_type_name();

    match (args as Box<dyn Any>).downcast::<T>() {
        Ok(args) => args,
        Err(args) => {
            #[cfg(debug_assertions)]
            let error = invalid_argument_type_error(std::any::type_name::<T>(), args_type_name);
            #[cfg(not(debug_assertions))]
            let error = invalid_argument_type_error();
            // Keep the original order: build the error before dropping the failed argument.
            drop(args);
            invalid_argument_type_panic(error);
        }
    }
}

pub fn downcast_args_ref<T: DynTaskInputs>(args: &dyn DynTaskInputs) -> &T {
    match (args as &dyn Any).downcast_ref::<T>() {
        Some(args) => args,
        None => {
            #[cfg(debug_assertions)]
            let error =
                invalid_argument_type_error(std::any::type_name::<T>(), args.dyn_type_name());
            #[cfg(not(debug_assertions))]
            let error = invalid_argument_type_error();
            invalid_argument_type_panic(error);
        }
    }
}

/// Downcast a `&mut dyn DynTaskInputsStorage` to a concrete [`StackDynTaskInputsStorage<T>`] and
/// take the value out, avoiding the intermediate heap allocation that `take_box` +
/// `downcast_args_owned` would require.
pub fn downcast_stack_args_owned<T: DynTaskInputs>(args: &mut dyn DynTaskInputsStorage) -> T {
    args.as_any_mut()
        .downcast_mut::<StackDynTaskInputsStorage<T>>()
        .unwrap_or_else(|| downcast_stack_args_owned_failed(std::any::type_name::<T>()))
        .take()
}

/// The failure path of [`downcast_stack_args_owned`], kept out of line and non-generic so the panic
/// message formatting isn't duplicated into every instance.
#[cold]
#[inline(never)]
#[track_caller]
fn downcast_stack_args_owned_failed(type_name: &'static str) -> ! {
    panic!(
        "downcast_stack_args_owned::<{type_name}> called with incorrect StackDynTaskInputsStorage \
         type",
    )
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

    /// Whether cell contents produced by this function's tasks are omitted from the persistent
    /// cache. A missing cell is recomputed from the persisted task inputs when it is read.
    pub is_skip_cell_serialization: bool,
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
        is_skip_cell_serialization: false,
    };

    pub const fn new<T: TaskFn>(
        name: &'static str,
        global_name: &'static str,
        arg_meta: ArgMeta,
        implementation: &'static T,
        is_root: bool,
        is_session_dependent: bool,
        is_skip_cell_serialization: bool,
    ) -> Self {
        Self {
            ty: RegistryType::new::<T>(name, global_name),
            arg_meta,
            implementation,
            is_root,
            is_session_dependent,
            is_skip_cell_serialization,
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
