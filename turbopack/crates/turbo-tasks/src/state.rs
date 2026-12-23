#[cfg(debug_assertions)]
use std::cell::Cell;
use std::{
    fmt::Debug,
    marker::PhantomData,
    mem::{replace, take},
    ops::{Deref, DerefMut},
    sync::atomic::{AtomicU32, Ordering},
};

use auto_hash_map::AutoSet;
use bincode::{Decode, Encode};
use parking_lot::{Mutex, MutexGuard};
use tracing::trace_span;

use crate::{
    InteriorMutator, Invalidator, OperationValue, get_interior_mutator, get_invalidator,
    manager::{
        assert_session_dependent_or_transient, mark_current_task_dirty, mark_state_created,
        mark_stateful, with_turbo_tasks,
    },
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

    /// Sets the value and returns the old value. Moves the readers to `invalidators`.
    ///
    /// The caller must release the lock before it drops the old value or invalidates the readers:
    /// both can reach into the backend, which takes task locks.
    #[must_use]
    fn set_unconditionally(&mut self, value: T, invalidators: &mut AutoSet<Invalidator>) -> T {
        *invalidators = take(&mut self.invalidators);
        replace(&mut self.value, value)
    }

    /// Moves the readers to `invalidators` if `update` changed the value, or if it panics, since
    /// the value might have changed in this case too.
    ///
    /// See [`Self::set_unconditionally`] for the locking contract on the invalidators.
    fn update_conditionally(
        &mut self,
        update: impl FnOnce(&mut T) -> bool,
        invalidators: &mut AutoSet<Invalidator>,
    ) {
        // Moved before the update, so that the caller has them when `update` panics.
        *invalidators = take(&mut self.invalidators);
        if !update(&mut self.value) {
            self.invalidators = take(invalidators);
        }
    }
}

impl<T: PartialEq> StateInner<T> {
    /// Returns the replaced value, or `value` itself if it was equal to the stored one (without
    /// touching the readers, since nothing changed). See [`Self::set_unconditionally`] for the
    /// locking contract on the returned value and invalidators.
    #[must_use]
    fn set(&mut self, value: T, invalidators: &mut AutoSet<Invalidator>) -> T {
        if self.value == value {
            return value;
        }
        self.set_unconditionally(value, invalidators)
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

/// Counts a change of a state as unfinished until this is dropped, also when the change panics.
///
/// A change is unfinished while the value might have changed, but not all readers of the old value
/// have been invalidated. A task that reads the state in this time might see the new value while it
/// is still clean, see [`mark_current_task_dirty`].
struct UnfinishedChange<'a>(&'a AtomicU32);

impl<'a> UnfinishedChange<'a> {
    fn new(unfinished_changes: &'a AtomicU32) -> Self {
        // Readers load the counter while holding the mutex that the change takes after this, so
        // they can't see the new value without this increment.
        unfinished_changes.fetch_add(1, Ordering::Relaxed);
        Self(unfinished_changes)
    }
}

impl Drop for UnfinishedChange<'_> {
    fn drop(&mut self) {
        // Pairs with the `Acquire` load of the readers: a reader that doesn't see this change as
        // unfinished anymore sees the invalidations it made.
        self.0.fetch_sub(1, Ordering::Release);
    }
}

/// Invalidates the tasks that read a [`TransientState`] before it changed when this is dropped,
/// also when the change panics.
///
/// Must be dropped *outside* the [`StateInner`] mutex guard; see
/// [`debug_assert_no_state_lock_held`]. A [`State`] doesn't use this: its readers are invalidated
/// by the backend, in the same step as the change.
struct InvalidateOnDrop(AutoSet<Invalidator>);

impl Drop for InvalidateOnDrop {
    fn drop(&mut self) {
        debug_assert_no_state_lock_held();
        if self.0.is_empty() {
            return;
        }
        let _span = trace_span!("state value changed").entered();
        with_turbo_tasks(|tt| Invalidator::invalidate_all(take(&mut self.0), &**tt));
    }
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
/// The value type that contains the `State` must use `#[turbo_tasks::value(evict = "never")]`.
/// Otherwise a task that still holds a reference to an evicted `State` would register itself as
/// dependent in the old copy, and later changes would not invalidate it. A persistent task that
/// creates a `State`, but no cell with such a value type, fails. This is checked per task, so it
/// can't detect an evictable `State` alongside an unrelated non-evictable cell.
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
    /// The number of [`UnfinishedChange`]s.
    #[bincode(skip)]
    unfinished_changes: AtomicU32,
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
        mark_state_created();
        Self {
            interior_mutator: get_interior_mutator(),
            unfinished_changes: AtomicU32::new(0),
            inner: Mutex::new(StateInner::new(value)),
        }
    }

    /// Applies `mutate` to the inner state as a change the backend must persist; see
    /// [`InteriorMutator::mutate`] for why marking and mutating are one step and what `mutate` must
    /// not do. Every change to the inner state, including registering a reader, goes through here.
    fn mutate<R>(&self, mutate: impl FnOnce(&mut StateInner<T>) -> R) -> R {
        self.interior_mutator.mutate(|| mutate(&mut self.lock()))
    }

    /// Like [`Self::mutate`], but `mutate` also gets a list for the readers that the change
    /// invalidates.
    /// The backend invalidates them in the same step, after the state's lock is released; see
    /// [`InteriorMutator::mutate_and_invalidate`].
    ///
    /// `before_invalidation` is a hook for tests, see [`Self::set_with_hook_for_testing`].
    fn mutate_and_invalidate<R>(
        &self,
        mutate: impl FnOnce(&mut StateInner<T>, &mut AutoSet<Invalidator>) -> R,
        before_invalidation: impl FnOnce(),
    ) -> R {
        debug_assert_no_state_lock_held();
        let (result, _unfinished_change) = self.interior_mutator.mutate_and_invalidate_with_hook(
            || {
                // Returned with the result, so it's dropped after the readers were invalidated.
                let unfinished_change = UnfinishedChange::new(&self.unfinished_changes);
                let mut invalidators = AutoSet::new();
                let result = mutate(&mut self.lock(), &mut invalidators);
                ((result, unfinished_change), invalidators)
            },
            before_invalidation,
        );
        result
    }

    /// Reads the value for the current task, which must be registered as a reader. Also returns
    /// whether a change is unfinished. In this case the caller must call
    /// [`mark_current_task_dirty`] after it has released the lock, since that takes task locks.
    fn read_registered(&self, inner: &StateInner<T>) -> (T, bool)
    where
        T: Clone,
    {
        let is_changing = self.unfinished_changes.load(Ordering::Acquire) > 0;
        (inner.value.clone(), is_changing)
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
        let already_registered = {
            let inner = self.lock();
            inner
                .invalidators
                .contains(&invalidator)
                .then(|| self.read_registered(&inner))
        };
        let (value, is_changing) = already_registered.unwrap_or_else(|| {
            // The invalidator set is persisted along with the value, so registering a new reader
            // changes this state's persisted form just as a `set` does. Done outside `mutate`,
            // eviction could drop the only copy that knows about the reader, and it would never be
            // invalidated again. The value is read under the same lock, so no `set` can happen in
            // between and invalidate this reader for a value that it has already seen.
            self.mutate(|inner| {
                inner.add_invalidator(invalidator);
                self.read_registered(inner)
            })
        });
        if is_changing {
            mark_current_task_dirty();
        }
        value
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
        self.set_with_hook_for_testing(value, || {});
    }

    /// Like [`State::set_unconditionally`], but calls `before_invalidation` when the value has
    /// changed, but the readers have not been invalidated yet.
    #[doc(hidden)]
    pub fn set_with_hook_for_testing(&self, value: T, before_invalidation: impl FnOnce()) {
        let old = self.mutate_and_invalidate(
            |inner, invalidators| inner.set_unconditionally(value, invalidators),
            before_invalidation,
        );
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
        let unused =
            self.mutate_and_invalidate(|inner, invalidators| inner.set(value, invalidators), || {});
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
/// The same warnings apply as for [`State`], including that the value type must use
/// `evict = "never"`.
pub struct TransientState<T> {
    /// The number of [`UnfinishedChange`]s.
    unfinished_changes: AtomicU32,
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
            unfinished_changes: AtomicU32::new(0),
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
        mark_state_created();
        Self {
            unfinished_changes: AtomicU32::new(0),
            inner: Mutex::new(StateInner::new(value)),
        }
    }

    /// Applies `mutate` to the inner state, and then invalidates the readers that it adds to the
    /// list, also when it panics.
    ///
    /// `before_invalidation` is a hook for tests, see [`Self::set_with_hook_for_testing`].
    fn mutate_and_invalidate<R>(
        &self,
        mutate: impl FnOnce(&mut StateInner<T>, &mut AutoSet<Invalidator>) -> R,
        before_invalidation: impl FnOnce(),
    ) -> R {
        // Dropped in reverse order: the change is finished after the readers were invalidated.
        let _unfinished_change = UnfinishedChange::new(&self.unfinished_changes);
        let mut invalidators = InvalidateOnDrop(AutoSet::new());
        let result = mutate(&mut self.lock(), &mut invalidators.0);
        before_invalidation();
        result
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
            if self.unfinished_changes.load(Ordering::Acquire) > 0 {
                // This takes task locks while holding the state's lock. That's fine here, because a
                // `TransientState` is never encoded, so nothing takes these locks in the opposite
                // order.
                mark_current_task_dirty();
            }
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
        self.set_with_hook_for_testing(value, || {});
    }

    /// Like [`TransientState::set_unconditionally`], but calls `before_invalidation` when the value
    /// has changed, but the readers have not been invalidated yet.
    #[doc(hidden)]
    pub fn set_with_hook_for_testing(&self, value: T, before_invalidation: impl FnOnce()) {
        let old = self.mutate_and_invalidate(
            |inner, invalidators| inner.set_unconditionally(value, invalidators),
            before_invalidation,
        );
        drop(old);
    }

    /// Whether a change has not finished invalidating the readers yet.
    #[doc(hidden)]
    pub fn has_unfinished_changes_for_testing(&self) -> bool {
        self.unfinished_changes.load(Ordering::Acquire) > 0
    }

    /// Updates the current state with the `update` function. The `update`
    /// function need to return `true` when the value was modified. Exposing
    /// the current value from the `update` function is not allowed and will
    /// result in incorrect cache invalidation.
    ///
    /// When `update` panics, the value might have changed too, so the readers are invalidated in
    /// this case as well.
    pub fn update_conditionally(&self, update: impl FnOnce(&mut T) -> bool) {
        self.mutate_and_invalidate(
            |inner, invalidators| inner.update_conditionally(update, invalidators),
            || {},
        );
    }
}

impl<T: PartialEq> TransientState<T> {
    /// Update the current state when the `value` is different from the current
    /// value. `T` must implement [PartialEq] for this to work.
    pub fn set(&self, value: T) {
        let unused =
            self.mutate_and_invalidate(|inner, invalidators| inner.set(value, invalidators), || {});
        drop(unused);
    }
}
