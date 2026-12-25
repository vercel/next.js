#[cfg(debug_assertions)]
use std::cell::Cell;
use std::{
    fmt::Debug,
    marker::PhantomData,
    mem::{replace, take},
    ops::{Deref, DerefMut},
};

use auto_hash_map::AutoSet;
use bincode::{Decode, Encode};
use parking_lot::{Mutex, MutexGuard};
use tracing::trace_span;

use crate::{
    InteriorMutator, Invalidator, OperationValue, get_interior_mutator, get_invalidator,
    manager::{assert_session_dependent_or_transient, mark_stateful, with_turbo_tasks},
};

#[derive(Encode, Decode)]
struct StateInner<T> {
    value: T,
    #[bincode(with = "persistent_invalidators_bincode")]
    invalidators: AutoSet<Invalidator>,
}

impl<T> StateInner<T> {
    fn new(value: T) -> Self {
        Self {
            value,
            invalidators: AutoSet::new(),
        }
    }

    fn add_invalidator(&mut self, invalidator: Invalidator) {
        self.invalidators.insert(invalidator);
    }

    /// Sets the value and returns the old value and the drained invalidators.
    ///
    /// The caller must release the lock before it drops the old value or invalidates the readers:
    /// both can reach into the backend, which takes task locks.
    #[must_use]
    fn set_unconditionally(&mut self, value: T) -> (T, AutoSet<Invalidator>) {
        (
            replace(&mut self.value, value),
            take(&mut self.invalidators),
        )
    }

    /// See [`Self::set_unconditionally`] for the locking contract on the
    /// returned invalidators.
    #[must_use]
    fn update_conditionally(
        &mut self,
        update: impl FnOnce(&mut T) -> bool,
    ) -> Option<AutoSet<Invalidator>> {
        if !update(&mut self.value) {
            return None;
        }
        Some(take(&mut self.invalidators))
    }
}

impl<T: PartialEq> StateInner<T> {
    /// Returns the replaced value, or `value` itself if it was equal to the stored one (with no
    /// invalidators, since nothing changed). See [`Self::set_unconditionally`] for the locking
    /// contract on the returned value and invalidators.
    #[must_use]
    fn set(&mut self, value: T) -> (T, Option<AutoSet<Invalidator>>) {
        if self.value == value {
            return (value, None);
        }
        let (old, invalidators) = self.set_unconditionally(value);
        (old, Some(invalidators))
    }
}

thread_local! {
    /// How many state locks the current thread holds; see [`StateLock`].
    #[cfg(debug_assertions)]
    static STATE_LOCKS_HELD: Cell<usize> = const { Cell::new(0) };
}

/// Asserts in debug builds that the current thread holds no state lock, before it invalidates a
/// state's readers: invalidating reaches into the backend, which takes task locks (a snapshot takes
/// a state's mutex while holding those).
fn debug_assert_no_state_lock_held() {
    #[cfg(debug_assertions)]
    assert_eq!(
        STATE_LOCKS_HELD.with(Cell::get),
        0,
        "a state's invalidators must not be run while a state lock is held"
    );
}

/// A held [`StateInner`] mutex. Every state lock is taken through this, so that debug builds can
/// count the locks each thread holds and assert that it holds none before invalidating readers.
///
/// The count is thread-local, so the lock must be released on the thread that took it. This is
/// explicitly `!Send`, because [`MutexGuard`] is `Send` with the `send_guard` feature of
/// `parking_lot`.
struct StateLock<'a, T> {
    guard: MutexGuard<'a, StateInner<T>>,
    _not_send: PhantomData<*const ()>,
}

impl<'a, T> StateLock<'a, T> {
    fn new(mutex: &'a Mutex<StateInner<T>>) -> Self {
        let guard = mutex.lock();
        #[cfg(debug_assertions)]
        STATE_LOCKS_HELD.with(|held| held.set(held.get() + 1));
        Self {
            guard,
            _not_send: PhantomData,
        }
    }
}

impl<T> Deref for StateLock<'_, T> {
    type Target = StateInner<T>;

    fn deref(&self) -> &Self::Target {
        &self.guard
    }
}

impl<T> DerefMut for StateLock<'_, T> {
    fn deref_mut(&mut self) -> &mut Self::Target {
        &mut self.guard
    }
}

impl<T> Drop for StateLock<'_, T> {
    fn drop(&mut self) {
        // The lock is `!Send`, so this runs on the thread that took it.
        #[cfg(debug_assertions)]
        STATE_LOCKS_HELD.with(|held| held.set(held.get() - 1));
    }
}

/// Invalidates every task that read a [`TransientState`] before it changed.
///
/// Must be called *outside* the [`StateInner`] mutex guard; see
/// [`debug_assert_no_state_lock_held`]. A [`State`] doesn't use this: its readers are invalidated
/// by the backend, in the same step as the change.
fn run_invalidators(invalidators: AutoSet<Invalidator>) {
    debug_assert_no_state_lock_held();
    if invalidators.is_empty() {
        return;
    }
    let _span = trace_span!("state value changed").entered();
    with_turbo_tasks(|tt| Invalidator::invalidate_all(invalidators, &**tt));
}

/// Read access to the value of a [`TransientState`], returned by [`TransientState::get`].
///
/// There is deliberately no mutable access: every change must go through the state's mutators so
/// that the tasks that read it are invalidated.
pub struct StateRef<'a, T> {
    inner: StateLock<'a, T>,
}

impl<T> Deref for StateRef<'_, T> {
    type Target = T;

    fn deref(&self) -> &Self::Target {
        &self.inner.value
    }
}

/// Encodes only the readers that are persisted themselves. The id of a transient task is
/// meaningless in another session, where it could refer to an unrelated task.
mod persistent_invalidators_bincode {
    use bincode::{
        BorrowDecode,
        de::{BorrowDecoder, Decoder},
        enc::Encoder,
        error::{DecodeError, EncodeError},
    };

    use super::*;

    pub fn encode<E: Encoder>(
        invalidators: &AutoSet<Invalidator>,
        encoder: &mut E,
    ) -> Result<(), EncodeError> {
        if !invalidators.iter().any(|i| i.task.is_transient()) {
            return invalidators.encode(encoder);
        }
        invalidators
            .iter()
            .filter(|i| !i.task.is_transient())
            .copied()
            .collect::<AutoSet<Invalidator>>()
            .encode(encoder)
    }

    pub fn decode<Context, D: Decoder<Context = Context>>(
        decoder: &mut D,
    ) -> Result<AutoSet<Invalidator>, DecodeError> {
        Decode::decode(decoder)
    }

    pub fn borrow_decode<'de, Context, D: BorrowDecoder<'de, Context = Context>>(
        decoder: &mut D,
    ) -> Result<AutoSet<Invalidator>, DecodeError> {
        BorrowDecode::borrow_decode(decoder)
    }
}

pub mod parking_lot_mutex_bincode {
    use bincode::{
        BorrowDecode,
        de::{BorrowDecoder, Decoder},
        enc::Encoder,
        error::{DecodeError, EncodeError},
    };

    use super::*;

    pub fn encode<T: Encode, E: Encoder>(
        mutex: &Mutex<T>,
        encoder: &mut E,
    ) -> Result<(), EncodeError> {
        mutex.lock().encode(encoder)
    }

    pub fn decode<Context, T: Decode<Context>, D: Decoder<Context = Context>>(
        decoder: &mut D,
    ) -> Result<Mutex<T>, DecodeError> {
        Ok(Mutex::new(T::decode(decoder)?))
    }

    pub fn borrow_decode<
        'de,
        Context,
        T: BorrowDecode<'de, Context>,
        D: BorrowDecoder<'de, Context = Context>,
    >(
        decoder: &mut D,
    ) -> Result<Mutex<T>, DecodeError> {
        Ok(Mutex::new(T::borrow_decode(decoder)?))
    }
}

/// **This API violates core assumption of turbo-tasks, is believed to be unsound, and there's no
/// plan fix it.** You should prefer to use [collectibles][crate::CollectiblesSource] instead of
/// state where at all possible. This API may be removed in the future.
///
/// An [internally-mutable] type, similar to [`RefCell`][std::cell::RefCell] or [`Mutex`] that can
/// be stored inside a [`VcValueType`].
///
/// **[`State`] should only be used with [`OperationVc`] and types that implement
/// [`OperationValue`]**.
///
/// Setting values inside a [`State`] bypasses the normal argument and return value tracking
/// that's tracks child function calls and re-runs tasks until their values settled. That system is
/// needed for [strong consistency]. [`OperationVc`] ensures that function calls are reconnected
/// with the parent/child call graph.
///
/// When reading a `State` with [`State::get`], the state itself (though not any values inside of
/// it) is marked as a dependency of the current task.
///
/// [internally-mutable]: https://doc.rust-lang.org/book/ch15-05-interior-mutability.html
/// [`VcValueType`]: crate::VcValueType
/// [strong consistency]: crate::OperationVc::read_strongly_consistent
/// [`OperationVc`]: crate::OperationVc
/// [`OperationValue`]: crate::OperationValue
#[derive(Encode, Decode)]
pub struct State<T> {
    interior_mutator: InteriorMutator,
    #[bincode(with = "parking_lot_mutex_bincode")]
    inner: Mutex<StateInner<T>>,
}

impl<T: Debug> Debug for State<T> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("State")
            .field("value", &self.lock().value)
            .finish()
    }
}

impl<T: Default + OperationValue> Default for State<T> {
    fn default() -> Self {
        // Need to be explicit to ensure marking as stateful.
        Self::new(Default::default())
    }
}

impl<T> PartialEq for State<T> {
    fn eq(&self, _other: &Self) -> bool {
        false
    }
}
impl<T> Eq for State<T> {}

impl<T> State<T> {
    fn lock(&self) -> StateLock<'_, T> {
        StateLock::new(&self.inner)
    }

    pub fn new(value: T) -> Self
    where
        T: OperationValue,
    {
        Self {
            interior_mutator: get_interior_mutator(),
            inner: Mutex::new(StateInner::new(value)),
        }
    }

    /// Applies `mutate` to the inner state as a change the backend must persist; see
    /// [`InteriorMutator::mutate`] for why marking and mutating are one step and what `mutate` must
    /// not do. Every change to the inner state, including registering a reader, goes through here.
    fn mutate<R>(&self, mutate: impl FnOnce(&mut StateInner<T>) -> R) -> R {
        self.interior_mutator.mutate(|| mutate(&mut self.lock()))
    }

    /// Like [`Self::mutate`], but `mutate` also returns the readers that the change invalidates.
    /// The backend invalidates them in the same step, after the state's lock is released; see
    /// [`InteriorMutator::mutate_and_invalidate`].
    fn mutate_and_invalidate<R>(
        &self,
        mutate: impl FnOnce(&mut StateInner<T>) -> (R, AutoSet<Invalidator>),
    ) -> R {
        debug_assert_no_state_lock_held();
        self.interior_mutator
            .mutate_and_invalidate(|| mutate(&mut self.lock()))
    }

    /// Gets a copy of the current value of the state. The current task will be registered as
    /// dependency of the state and will be invalidated when the state changes.
    ///
    /// This returns a copy rather than a reference so that the state's lock is never held beyond
    /// this call: a caller holding it while calling into turbo-tasks could deadlock against a
    /// concurrent change to the state, which takes the lock inside a backend operation.
    pub fn get(&self) -> T
    where
        T: Clone,
    {
        let Some(invalidator) = get_invalidator() else {
            return self.get_untracked();
        };
        {
            let inner = self.lock();
            if inner.invalidators.contains(&invalidator) {
                return inner.value.clone();
            }
        }
        // The invalidator set is persisted along with the value, so registering a new reader
        // changes this state's persisted form just as a `set` does. Done outside `mutate`, eviction
        // could drop the only copy that knows about the reader, and it would never be invalidated
        // again. The value is read under the same lock, so no `set` can happen in between and
        // invalidate this reader for a value that it has already seen.
        self.mutate(|inner| {
            inner.add_invalidator(invalidator);
            inner.value.clone()
        })
    }

    /// Gets a copy of the current value of the state. Untracked.
    pub fn get_untracked(&self) -> T
    where
        T: Clone,
    {
        self.lock().value.clone()
    }

    /// Sets the current state without comparing it with the old value. This
    /// should only be used if one is sure that the value has changed.
    pub fn set_unconditionally(&self, value: T) {
        let old = self.mutate_and_invalidate(|inner| inner.set_unconditionally(value));
        drop(old);
    }
}

impl<T: PartialEq> State<T> {
    /// Update the current state when the `value` is different from the current
    /// value. `T` must implement [PartialEq] for this to work.
    pub fn set(&self, value: T) {
        // Checked up front as well as inside `mutate`: an unchanged value then costs no more than
        // the comparison, without entering `mutate` at all.
        if self.lock().value == value {
            return;
        }
        let unused = self.mutate_and_invalidate(|inner| {
            let (unused, invalidators) = inner.set(value);
            (unused, invalidators.unwrap_or_default())
        });
        drop(unused);
    }
}

/// Like [`State`], but never persisted: for values that are themselves never persisted, i.e.
/// declared with `serialization = "skip"`, or for fields that a persisted value skips and
/// recreates empty in each session.
///
/// A [`State`] keeps its persisted copy in sync on every change, which costs a backend operation.
/// A `TransientState` needs none of that, since there is no persisted copy to keep in sync. For the
/// same reason it can hand out a reference to its value instead of a copy, and offers
/// [`update_conditionally`][Self::update_conditionally] to modify the value in place.
///
/// The same warnings apply as for [`State`].
pub struct TransientState<T> {
    inner: Mutex<StateInner<T>>,
}

impl<T: Debug> Debug for TransientState<T> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TransientState")
            .field("value", &self.lock().value)
            .finish()
    }
}

impl<T: Default + OperationValue> Default for TransientState<T> {
    /// Unlike [`TransientState::new`], this doesn't record anything about the current task: it's
    /// also used to decode a persisted value that skips this field, which can happen in another
    /// task than the one that created the value, or outside of a task.
    fn default() -> Self {
        Self {
            inner: Mutex::new(StateInner::new(Default::default())),
        }
    }
}

impl<T> PartialEq for TransientState<T> {
    fn eq(&self, _other: &Self) -> bool {
        false
    }
}
impl<T> Eq for TransientState<T> {}

impl<T> TransientState<T> {
    fn lock(&self) -> StateLock<'_, T> {
        StateLock::new(&self.inner)
    }

    pub fn new(value: T) -> Self
    where
        T: OperationValue,
    {
        mark_stateful();
        Self {
            inner: Mutex::new(StateInner::new(value)),
        }
    }

    /// Gets the current value of the state. The current task will be registered
    /// as dependency of the state and will be invalidated when the state
    /// changes.
    ///
    /// The state and the readers it knows about are lost when the session ends, so a reader
    /// restored from the persistent cache would never be invalidated again. This panics unless the
    /// current task is a `#[turbo_tasks::function(session_dependent)]`, which executes again in
    /// every session, or transient, which is never persisted.
    pub fn get(&self) -> StateRef<'_, T> {
        let invalidator = get_invalidator();
        if invalidator.is_some() {
            assert_session_dependent_or_transient("TransientState::get()");
        }
        let mut inner = self.lock();
        if let Some(invalidator) = invalidator {
            inner.add_invalidator(invalidator);
        }
        StateRef { inner }
    }

    /// Gets the current value of the state. Untracked.
    pub fn get_untracked(&self) -> StateRef<'_, T> {
        StateRef { inner: self.lock() }
    }

    /// Sets the current state without comparing it with the old value. This
    /// should only be used if one is sure that the value has changed.
    pub fn set_unconditionally(&self, value: T) {
        let (old, invalidators) = self.lock().set_unconditionally(value);
        drop(old);
        run_invalidators(invalidators);
    }

    /// Updates the current state with the `update` function. The `update`
    /// function need to return `true` when the value was modified. Exposing
    /// the current value from the `update` function is not allowed and will
    /// result in incorrect cache invalidation.
    pub fn update_conditionally(&self, update: impl FnOnce(&mut T) -> bool) {
        let invalidators = self.lock().update_conditionally(update);
        if let Some(invalidators) = invalidators {
            run_invalidators(invalidators);
        }
    }
}

impl<T: PartialEq> TransientState<T> {
    /// Update the current state when the `value` is different from the current
    /// value. `T` must implement [PartialEq] for this to work.
    pub fn set(&self, value: T) {
        let (unused, invalidators) = self.lock().set(value);
        drop(unused);
        if let Some(invalidators) = invalidators {
            run_invalidators(invalidators);
        }
    }
}
