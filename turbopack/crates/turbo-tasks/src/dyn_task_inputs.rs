use std::{
    any::{Any, type_name},
    fmt::Debug,
    hash::Hash,
};

use turbo_dyn_eq_hash::{
    DynEq, DynHash, impl_eq_for_dyn, impl_hash_for_dyn, impl_partial_eq_for_dyn,
};

use crate::{RawVc, cached_task_type::CachedTaskTypeArc, macro_helpers::NativeFunction};

pub trait DynTaskInputs: Debug + DynEq + DynHash + Send + Sync + 'static {
    #[cfg(debug_assertions)]
    fn dyn_type_name(&self) -> &'static str;
}

impl<T> DynTaskInputs for T
where
    T: Debug + Eq + Hash + Send + Sync + 'static,
{
    #[cfg(debug_assertions)]
    fn dyn_type_name(&self) -> &'static str {
        std::any::type_name::<T>()
    }
}

impl_partial_eq_for_dyn!(dyn DynTaskInputs);
impl_eq_for_dyn!(dyn DynTaskInputs);
impl_hash_for_dyn!(dyn DynTaskInputs);

pub fn any_as_encode<T: Any>(this: &dyn Any) -> &T {
    if let Some(enc) = this.downcast_ref::<T>() {
        return enc;
    }
    any_as_encode_failed(type_name::<T>());
}

/// The failure path of [`any_as_encode`], kept out of line and non-generic so the panic message
/// formatting isn't duplicated into every instance.
#[cold]
#[inline(never)]
#[track_caller]
fn any_as_encode_failed(type_name: &'static str) -> ! {
    unreachable!("any_as_encode::<{}> called with invalid type", type_name);
}

/// A trait for task arguments that reside on the stack (or in a future's state) with their
/// concrete type.
///
/// This enables deferred allocation: on the cache-hit path (~85%), we only borrow
/// the argument via [`as_ref`](DynTaskInputsStorage::as_ref) for hash/equality lookups,
/// avoiding any heap allocation. On cache miss,
/// [`take_task_type`](DynTaskInputsStorage::take_task_type) moves the value straight into the
/// allocation of the new task type with zero clones.
pub trait DynTaskInputsStorage {
    /// Borrow the argument as a type-erased reference (for cache lookup).
    fn as_ref(&self) -> &dyn DynTaskInputs;
    /// Move the argument out into a heap-allocated Box (panics if already taken). Used when the
    /// unresolved argument has to be kept by a local resolve task.
    fn take_box(&mut self) -> Box<dyn DynTaskInputs>;
    /// Move the argument into a new task type, which stores it in the same allocation (panics if
    /// already taken).
    fn take_task_type(
        &mut self,
        native_fn: &'static NativeFunction,
        this: Option<RawVc>,
    ) -> CachedTaskTypeArc;
    /// Downcast to `&mut dyn Any` for concrete type recovery without boxing.
    fn as_any_mut(&mut self) -> &mut dyn Any;
}

/// Stack-resident slot wrapping a concrete typed value.
///
/// Created by macro-generated callsites and by argument resolution. The value starts in `Some`;
/// [`take_task_type`](DynTaskInputsStorage::take_task_type) moves it into a new task type on cache
/// miss.
#[repr(transparent)]
pub struct StackDynTaskInputsStorage<T> {
    slot: Option<T>,
}

impl<T> StackDynTaskInputsStorage<T> {
    #[inline]
    pub fn new(value: T) -> Self {
        Self { slot: Some(value) }
    }

    #[inline]
    pub fn take(&mut self) -> T {
        self.slot
            .take()
            .expect("StackDynTaskInputsStorage::take called after value was already taken")
    }
}

impl<T: DynTaskInputs> DynTaskInputsStorage for StackDynTaskInputsStorage<T> {
    #[inline]
    fn as_ref(&self) -> &dyn DynTaskInputs {
        self.slot
            .as_ref()
            .expect("StackDynTaskInputsStorage::as_ref called after take_box")
    }

    #[inline]
    fn take_box(&mut self) -> Box<dyn DynTaskInputs> {
        Box::new(
            self.slot
                .take()
                .expect("StackDynTaskInputsStorage::take_box called twice"),
        )
    }

    #[inline]
    fn take_task_type(
        &mut self,
        native_fn: &'static NativeFunction,
        this: Option<RawVc>,
    ) -> CachedTaskTypeArc {
        let arg = self
            .slot
            .take()
            .expect("StackDynTaskInputsStorage::take_task_type called after the value was taken");
        CachedTaskTypeArc::new(native_fn, this, arg)
    }

    #[inline]
    fn as_any_mut(&mut self) -> &mut dyn Any {
        self
    }
}
