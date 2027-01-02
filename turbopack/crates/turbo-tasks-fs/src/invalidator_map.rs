//! Path-keyed invalidator maps and the pending-invalidation tokens that make concurrent
//! invalidations of the same path wait for each other.
//!
//! Invalidating a path takes its invalidators out of the map and then applies them (marks the
//! reading tasks dirty). Between the two steps, a concurrent invalidation of the same path would
//! find nothing to do and could return before the tasks are dirty, so a following strongly
//! consistent read would observe stale results. To prevent that, an [`InvalidationScope`] leaves a
//! pending token on every entry it drains. Any other invalidation that reaches such an entry waits
//! for the token after it has applied its own invalidators. Invalidations of unrelated paths never
//! see each other's tokens and don't wait.
//!
//! If an invalidation unwinds before it has applied what it drained, it restores the drained
//! invalidators to their entries and marks its token aborted. Invalidations waiting for it then
//! redo their own invalidation (see [`invalidate_with_retry`]), which drains and applies the
//! restored invalidators of the paths they select.

use std::{
    collections::{BTreeMap, btree_map},
    iter::Peekable,
    mem::take,
    ops::Bound,
    path::{Path, PathBuf},
    sync::Arc,
};

use concurrent_queue::ConcurrentQueue;
use parking_lot::{Condvar, Mutex, MutexGuard};
use rustc_hash::FxHashSet;
use smallvec::SmallVec;
use turbo_tasks::Invalidator;

pub struct InvalidatorMap {
    queue: ConcurrentQueue<(Arc<PathBuf>, Invalidator)>,
    map: Mutex<LockedInvalidatorMap>,
}

impl Default for InvalidatorMap {
    fn default() -> Self {
        Self {
            queue: ConcurrentQueue::unbounded(),
            map: Mutex::<LockedInvalidatorMap>::default(),
        }
    }
}

impl InvalidatorMap {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn lock(&self) -> MutexGuard<'_, LockedInvalidatorMap> {
        let mut guard = self.map.lock();
        while let Ok((key, value)) = self.queue.pop() {
            if let Some(entry) = guard.entries.get_mut(key.as_path()) {
                entry.invalidators.insert(value);
            } else {
                let key = match Arc::try_unwrap(key) {
                    Ok(key) => key.into_boxed_path(),
                    Err(key) => Box::from(key.as_path()),
                };
                guard.entries.insert(
                    key,
                    InvalidatorEntry {
                        invalidators: FxHashSet::from_iter([value]),
                        pending: SmallVec::new(),
                    },
                );
            }
        }
        guard
    }

    pub fn insert(&self, key: Arc<PathBuf>, invalidator: Invalidator) {
        self.queue.push((key, invalidator)).unwrap_or_else(|err| {
            let (key, ..) = err.into_inner();
            // PushError<T> is not Debug
            panic!(
                "failed to push {key:?} queue push should never fail, queue is unbounded and \
                 never closed"
            )
        });
    }
}

/// The invalidators registered for one path, plus the tokens of the invalidations that drained
/// this path and haven't finished applying yet.
#[derive(Default)]
struct InvalidatorEntry {
    invalidators: FxHashSet<Invalidator>,
    /// Every unfinished invalidation of this path. Overlapping invalidations each add their own
    /// token and only ever remove their own, so a later invalidation sees all of them.
    pending: SmallVec<[Arc<PendingInvalidation>; 1]>,
}

impl InvalidatorEntry {
    fn is_empty(&self) -> bool {
        self.invalidators.is_empty() && self.pending.is_empty()
    }

    fn remove_token(&mut self, token: &Arc<PendingInvalidation>) {
        self.pending.retain(|pending| !Arc::ptr_eq(pending, token));
    }
}

/// The locked contents of an [`InvalidatorMap`].
///
/// Entries may hold only pending tokens and no invalidators. Such entries don't count as tracked
/// reads: use [`Self::has_invalidators`] and [`Self::has_invalidators_in_path_or_children`].
#[derive(Default)]
pub struct LockedInvalidatorMap {
    entries: BTreeMap<Box<Path>, InvalidatorEntry>,
}

impl LockedInvalidatorMap {
    /// Returns whether any task currently tracks `path`.
    pub fn has_invalidators(&self, path: &Path) -> bool {
        self.entries
            .get(path)
            .is_some_and(|entry| !entry.invalidators.is_empty())
    }

    /// Returns whether any task currently tracks `path` or any of its children.
    pub fn has_invalidators_in_path_or_children(&self, path: &Path) -> bool {
        self.entries
            .range::<Path, _>((Bound::Included(path), Bound::Unbounded))
            .take_while(|(key, _)| key.starts_with(path))
            .any(|(_, entry)| !entry.invalidators.is_empty())
    }

    /// Returns whether the map has no entries at all, including entries with only pending
    /// tokens.
    #[cfg(test)]
    pub fn is_empty(&self) -> bool {
        self.entries.is_empty()
    }
}

/// Test helper: blocks until some invalidation waits for a pending token on `path` in `map`.
///
/// # Panics
///
/// After 10 seconds without such a waiter.
#[cfg(test)]
pub(crate) fn wait_for_waiter(map: &InvalidatorMap, path: &Path) {
    use std::{
        sync::atomic::Ordering,
        time::{Duration, Instant},
    };

    let deadline = Instant::now() + Duration::from_secs(10);
    loop {
        let has_waiter = map.lock().entries.get(path).is_some_and(|entry| {
            entry
                .pending
                .iter()
                .any(|pending| pending.waiters.load(Ordering::SeqCst) > 0)
        });
        if has_waiter {
            return;
        }
        assert!(
            Instant::now() < deadline,
            "no invalidation waited for {path:?}"
        );
        std::thread::sleep(Duration::from_millis(1));
    }
}

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum PendingState {
    Pending,
    Done,
    Aborted,
}

/// The token of one invalidation. It is shared by every entry that invalidation drained, so a
/// full invalidation allocates one token, not one per path. A scope that drains nothing never
/// allocates one.
#[derive(Debug)]
pub(crate) struct PendingInvalidation {
    state: Mutex<PendingState>,
    finished: Condvar,
    /// How many invalidations started waiting for this token, see [`wait_for_waiter`].
    #[cfg(test)]
    waiters: std::sync::atomic::AtomicUsize,
}

impl PendingInvalidation {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(PendingState::Pending),
            finished: Condvar::new(),
            #[cfg(test)]
            waiters: Default::default(),
        })
    }

    fn finish(&self, state: PendingState) {
        *self.state.lock() = state;
        self.finished.notify_all();
    }

    /// Blocks until the invalidation has finished. Returns immediately if it already finished.
    ///
    /// Returns `false` when the invalidation aborted: it unwound before applying what it drained
    /// and restored those invalidators to their entries, so the waiter has to drain them again.
    fn wait(&self) -> bool {
        let mut state = self.state.lock();
        #[cfg(test)]
        self.waiters
            .fetch_add(1, std::sync::atomic::Ordering::SeqCst);
        while *state == PendingState::Pending {
            self.finished.wait(&mut state);
        }
        *state == PendingState::Done
    }
}

/// Invalidators drained from one entry, kept by the [`InvalidationScope`] until they have been
/// applied, so that they can be restored if the scope unwinds first.
struct Drained<'a> {
    map: &'a InvalidatorMap,
    path: Box<Path>,
    invalidators: FxHashSet<Invalidator>,
}

/// The outcome of [`InvalidationScope::finish`].
#[must_use]
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub(crate) enum Finished {
    /// Every invalidator registered for the drained paths before draining has been applied.
    Done,
    /// A concurrent invalidation of a drained path aborted and restored its invalidators. The
    /// caller has to redo its invalidation to apply them, see [`invalidate_with_retry`].
    Retry,
}

/// One attempt of an invalidation of a filesystem: drains invalidators from [`InvalidatorMap`]s
/// while leaving a pending token in their place, and [finishes](Self::finish) once the caller has
/// applied them.
///
/// Usage (normally through [`invalidate_with_retry`]):
/// 1. Create the scope before locking any map, so that on unwind the map guards are released before
///    the scope's [`Drop`] locks the maps again.
/// 2. Drain entries with the `drain_*` methods while holding the map guards.
/// 3. Drop the guards, then apply [`Self::invalidators`] (computing reasons from
///    [`Self::drained_paths`] if needed), and call [`Self::finish`].
///
/// The scope keeps the drained invalidators until `finish`. If it is dropped before (i.e. the
/// caller unwound while computing reasons or applying), it restores them to their entries, so
/// that they aren't lost, and marks its token aborted.
///
/// `finish` removes the scope's token, wakes invalidations waiting for it, and then waits for the
/// tokens of other unfinished invalidations found on the drained entries. When it returns
/// [`Finished::Done`], every invalidator that was registered for those paths before draining has
/// been applied.
///
/// This can't deadlock: a scope waits only after its own token is finished and while holding no
/// map lock, and finishing a token never waits for anything.
pub(crate) struct InvalidationScope<'a> {
    /// Allocated when the scope drains its first invalidators.
    token: Option<Arc<PendingInvalidation>>,
    drained: Vec<Drained<'a>>,
    wait_for: SmallVec<[Arc<PendingInvalidation>; 1]>,
    finished: bool,
}

impl<'a> InvalidationScope<'a> {
    pub fn new() -> Self {
        Self {
            token: None,
            drained: Vec::new(),
            wait_for: SmallVec::new(),
            finished: false,
        }
    }

    fn is_own_token(&self, pending: &Arc<PendingInvalidation>) -> bool {
        self.token
            .as_ref()
            .is_some_and(|token| Arc::ptr_eq(token, pending))
    }

    /// Drains every entry of `map`. `guard` must be the locked `map`.
    pub fn drain_all(&mut self, map: &'a InvalidatorMap, guard: &mut LockedInvalidatorMap) {
        for (path, entry) in guard.entries.iter_mut() {
            self.drain_entry(map, path, entry);
        }
    }

    /// Drains the entry for exactly `path` of `map`. `guard` must be the locked `map`. Returns
    /// whether it drained any invalidators.
    pub fn drain_path(
        &mut self,
        map: &'a InvalidatorMap,
        guard: &mut LockedInvalidatorMap,
        path: &Path,
    ) -> bool {
        match guard.entries.get_mut(path) {
            Some(entry) => self.drain_entry(map, path, entry),
            None => false,
        }
    }

    /// Drains the entries for `path` and all of its children in `map`. `guard` must be the
    /// locked `map`. Returns whether it drained any invalidators.
    pub fn drain_path_with_children(
        &mut self,
        map: &'a InvalidatorMap,
        guard: &mut LockedInvalidatorMap,
        path: &Path,
    ) -> bool {
        let mut drained = false;
        // `Path` orders by components, so a path is immediately followed by its children.
        let mut cursor = guard.entries.lower_bound_mut(Bound::Included(path));
        while let Some((key, entry)) = cursor.next() {
            if !key.starts_with(path) {
                break;
            }
            drained |= self.drain_entry(map, key, entry);
        }
        drained
    }

    /// Takes the invalidators of `entry`, collects the tokens of other unfinished invalidations
    /// on it, and adds this scope's token if there was anything to drain.
    fn drain_entry(
        &mut self,
        map: &'a InvalidatorMap,
        path: &Path,
        entry: &mut InvalidatorEntry,
    ) -> bool {
        for pending in &entry.pending {
            if !self.is_own_token(pending)
                && !self
                    .wait_for
                    .iter()
                    .any(|known| Arc::ptr_eq(known, pending))
            {
                self.wait_for.push(pending.clone());
            }
        }
        if entry.invalidators.is_empty() {
            return false;
        }
        let token = self.token.get_or_insert_with(PendingInvalidation::new);
        if !entry
            .pending
            .iter()
            .any(|pending| Arc::ptr_eq(pending, token))
        {
            entry.pending.push(token.clone());
        }
        self.drained.push(Drained {
            map,
            path: Box::from(path),
            invalidators: take(&mut entry.invalidators),
        });
        true
    }

    /// Whether this scope drained any invalidators.
    pub fn is_empty(&self) -> bool {
        self.drained.is_empty()
    }

    /// The paths this scope drained invalidators from, once per drained entry.
    pub fn drained_paths(&self) -> impl Iterator<Item = &Path> {
        self.drained.iter().map(|drained| &*drained.path)
    }

    /// The drained invalidators, to be applied by the caller. May contain duplicates.
    pub fn invalidators(&self) -> impl Iterator<Item = Invalidator> + '_ {
        self.drained
            .iter()
            .flat_map(|drained| drained.invalidators.iter().copied())
    }

    /// Removes this scope's token from the drained entries (keeping their newly registered
    /// invalidators and other invalidations' tokens) and wakes the waiters. When aborting, also
    /// restores the drained invalidators, under the same map lock that removes the token, before
    /// publishing the aborted state.
    fn release(&mut self, state: PendingState) {
        let Some(token) = self.token.take() else {
            // Nothing was drained, so no entry holds a token of this scope.
            return;
        };
        let restore = state == PendingState::Aborted;
        let mut drained = take(&mut self.drained).into_iter().peekable();
        while let Some(first) = drained.next() {
            let map = first.map;
            let mut guard = map.lock();
            release_entry(&mut guard, first, &token, restore);
            release_same_map(&mut guard, map, &mut drained, &token, restore);
        }
        token.finish(state);
    }

    /// Call once the drained invalidators have been applied. Releases this scope's token, then
    /// waits for the other unfinished invalidations of the drained paths.
    pub fn finish(mut self) -> Finished {
        self.release(PendingState::Done);
        self.finished = true;
        let mut finished = Finished::Done;
        for pending in take(&mut self.wait_for) {
            if !pending.wait() {
                finished = Finished::Retry;
            }
        }
        finished
    }
}

fn release_same_map<'a>(
    guard: &mut LockedInvalidatorMap,
    map: &'a InvalidatorMap,
    drained: &mut Peekable<impl Iterator<Item = Drained<'a>>>,
    token: &Arc<PendingInvalidation>,
    restore: bool,
) {
    while let Some(next) = drained.next_if(|next| std::ptr::eq(next.map, map)) {
        release_entry(guard, next, token, restore);
    }
}

fn release_entry(
    guard: &mut LockedInvalidatorMap,
    drained: Drained<'_>,
    token: &Arc<PendingInvalidation>,
    restore: bool,
) {
    match guard.entries.entry(drained.path) {
        btree_map::Entry::Occupied(mut entry) => {
            let entry_value = entry.get_mut();
            entry_value.remove_token(token);
            if restore {
                entry_value.invalidators.extend(drained.invalidators);
            }
            if entry.get().is_empty() {
                entry.remove();
            }
        }
        // Not expected (the token keeps the entry alive), but don't lose the invalidators.
        btree_map::Entry::Vacant(entry) => {
            if restore && !drained.invalidators.is_empty() {
                entry.insert(InvalidatorEntry {
                    invalidators: drained.invalidators,
                    pending: SmallVec::new(),
                });
            }
        }
    }
}

impl Drop for InvalidationScope<'_> {
    fn drop(&mut self) {
        if !self.finished {
            // Unwinding before the invalidators were applied: restore them and tell the waiters
            // to drain them again.
            self.release(PendingState::Aborted);
        }
    }
}

/// Runs `attempt` until no concurrent invalidation it waited for aborted.
///
/// `attempt` drains through the given scope, releases the map guards and applies what it drained.
/// If it unwinds, the scope restores the drained invalidators and the panic propagates. If a
/// concurrent invalidation of a drained path aborted, its restored invalidators are drained and
/// applied by the next attempt. Each retry requires another invalidation to have panicked, so this
/// doesn't loop without them.
pub(crate) fn invalidate_with_retry<'a>(mut attempt: impl FnMut(&mut InvalidationScope<'a>)) {
    loop {
        let mut scope = InvalidationScope::new();
        attempt(&mut scope);
        if scope.finish() == Finished::Done {
            return;
        }
    }
}

#[cfg(test)]
mod tests {
    use std::{
        panic::{AssertUnwindSafe, catch_unwind},
        path::Path,
    };

    use turbo_tasks::TurboTasks;
    use turbo_tasks_backend::{BackendOptions, TurboTasksBackend, noop_backing_storage};

    use super::*;

    fn pending_count(map: &InvalidatorMap, path: &Path) -> usize {
        map.lock()
            .entries
            .get(path)
            .map_or(0, |entry| entry.pending.len())
    }

    fn invalidator_count(map: &InvalidatorMap, path: &Path) -> usize {
        map.lock()
            .entries
            .get(path)
            .map_or(0, |entry| entry.invalidators.len())
    }

    /// Runs `test` with two distinct invalidators (of two turbo-tasks root tasks). The test only
    /// moves them between maps, it never applies them.
    async fn with_invalidators(test: impl FnOnce(Invalidator, Invalidator)) {
        let tt = TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        let invalidator =
            || tt.run_once(async { anyhow::Ok(turbo_tasks::get_invalidator().unwrap()) });
        let first = invalidator().await.unwrap();
        let second = invalidator().await.unwrap();
        assert_ne!(first, second);
        test(first, second);
    }

    #[test]
    fn waiting_for_a_finished_token_returns_immediately() {
        let token = PendingInvalidation::new();
        token.finish(PendingState::Done);
        assert!(token.wait());
        let token = PendingInvalidation::new();
        token.finish(PendingState::Aborted);
        assert!(!token.wait());
    }

    /// Finishing removes only the finishing scope's token and keeps invalidators registered after
    /// it drained the entry. The entry is removed once nothing is left.
    #[cfg(not(miri))]
    #[tokio::test]
    async fn finishing_keeps_new_invalidators_and_other_tokens() {
        with_invalidators(|invalidator, _| {
            let map = InvalidatorMap::new();
            let path = Path::new("root/file");
            map.insert(Arc::new(path.to_path_buf()), invalidator);

            let mut a = InvalidationScope::new();
            assert!(a.drain_path(&map, &mut map.lock(), path));
            assert!(!map.lock().has_invalidators(path));
            assert_eq!(pending_count(&map, path), 1);

            map.insert(Arc::new(path.to_path_buf()), invalidator);
            let mut b = InvalidationScope::new();
            assert!(b.drain_path(&map, &mut map.lock(), path));
            assert_eq!(pending_count(&map, path), 2);

            // Registered after both drained the entry.
            map.insert(Arc::new(path.to_path_buf()), invalidator);
            assert_eq!(a.finish(), Finished::Done);
            assert!(map.lock().has_invalidators(path));
            assert_eq!(pending_count(&map, path), 1);

            // B waits for A, which is finished.
            assert_eq!(b.finish(), Finished::Done);
            assert!(map.lock().has_invalidators(path));
            assert_eq!(pending_count(&map, path), 0);

            let mut c = InvalidationScope::new();
            assert!(c.drain_path(&map, &mut map.lock(), path));
            assert_eq!(c.finish(), Finished::Done);
            assert!(map.lock().is_empty());
        })
        .await;
    }

    /// A scope that unwinds restores what it drained, merged with invalidators registered in the
    /// meantime, and keeps other scopes' tokens. Its waiter is told to retry, and the retry drains
    /// the restored invalidators.
    #[cfg(not(miri))]
    #[tokio::test]
    async fn unwinding_restores_drained_invalidators() {
        with_invalidators(|first, second| {
            let map = InvalidatorMap::new();
            let path = Path::new("root/file");
            map.insert(Arc::new(path.to_path_buf()), first);

            let mut aborted = InvalidationScope::new();
            assert!(aborted.drain_path(&map, &mut map.lock(), path));
            // Registered meantime and drained by another, still unfinished scope.
            map.insert(Arc::new(path.to_path_buf()), second);
            let mut other = InvalidationScope::new();
            assert!(other.drain_path(&map, &mut map.lock(), path));
            // Registered meantime again.
            map.insert(Arc::new(path.to_path_buf()), second);
            assert_eq!(pending_count(&map, path), 2);

            assert!(
                catch_unwind(AssertUnwindSafe(move || {
                    let _aborted = aborted;
                    panic!("applying failed");
                }))
                .is_err()
            );
            // `first` is restored next to `second`, `other`'s token is kept.
            assert_eq!(invalidator_count(&map, path), 2);
            assert_eq!(pending_count(&map, path), 1);

            // `other` waited for the aborted scope, so it has to retry.
            assert_eq!(other.finish(), Finished::Retry);
            let mut retry = InvalidationScope::new();
            assert!(retry.drain_path(&map, &mut map.lock(), path));
            assert_eq!(
                retry.invalidators().collect::<FxHashSet<_>>(),
                FxHashSet::from_iter([first, second])
            );
            assert_eq!(retry.finish(), Finished::Done);
            assert!(map.lock().is_empty());
        })
        .await;
    }

    /// An attempt that unwinds after a full drain (e.g. computing reasons or applying) restores
    /// every drained entry, and the panic propagates.
    #[cfg(not(miri))]
    #[tokio::test]
    async fn unwinding_from_an_attempt_restores_a_full_drain() {
        with_invalidators(|invalidator, _| {
            let map = InvalidatorMap::new();
            for path in ["a", "b"] {
                map.insert(Arc::new(PathBuf::from(path)), invalidator);
            }

            let unwound = catch_unwind(AssertUnwindSafe(|| {
                invalidate_with_retry(|scope| {
                    scope.drain_all(&map, &mut map.lock());
                    assert_eq!(scope.drained_paths().count(), 2);
                    panic!("applying failed");
                })
            }));
            assert!(unwound.is_err());
            for path in ["a", "b"] {
                assert!(map.lock().has_invalidators(Path::new(path)));
                assert_eq!(pending_count(&map, Path::new(path)), 0);
            }
        })
        .await;
    }

    /// A waiter whose selection overlaps only part of an aborted drain re-drains just its own
    /// paths. The restored invalidators of the other paths stay registered.
    #[cfg(not(miri))]
    #[tokio::test]
    async fn retry_only_applies_the_waiters_own_paths() {
        with_invalidators(|invalidator, _| {
            let map = InvalidatorMap::new();
            for path in ["a", "b"] {
                map.insert(Arc::new(PathBuf::from(path)), invalidator);
            }
            let mut aborted = InvalidationScope::new();
            aborted.drain_all(&map, &mut map.lock());

            // The waiter only selects `a`, which holds only the aborted scope's token.
            let mut waiter = InvalidationScope::new();
            assert!(!waiter.drain_path(&map, &mut map.lock(), Path::new("a")));
            assert!(
                catch_unwind(AssertUnwindSafe(move || {
                    let _aborted = aborted;
                    panic!("applying failed");
                }))
                .is_err()
            );
            assert_eq!(waiter.finish(), Finished::Retry);

            let mut retry = InvalidationScope::new();
            assert!(retry.drain_path(&map, &mut map.lock(), Path::new("a")));
            assert_eq!(retry.drained_paths().collect::<Vec<_>>(), [Path::new("a")]);
            assert_eq!(retry.finish(), Finished::Done);
            assert!(!map.lock().has_invalidators(Path::new("a")));
            assert!(map.lock().has_invalidators(Path::new("b")));
        })
        .await;
    }

    /// Draining a path with children drains exactly the path and its descendants, and only the
    /// entries with invalidators count as tracked.
    #[cfg(not(miri))]
    #[tokio::test]
    async fn drain_path_with_children_selects_descendants() {
        with_invalidators(|invalidator, _| {
            let map = InvalidatorMap::new();
            for path in ["a", "a/b", "a/b/c", "a/b/d/e", "a/bc", "a/c", "z/a/b"] {
                map.insert(Arc::new(PathBuf::from(path)), invalidator);
            }
            assert!(
                map.lock()
                    .has_invalidators_in_path_or_children(Path::new("a/b"))
            );

            let mut scope = InvalidationScope::new();
            assert!(scope.drain_path_with_children(&map, &mut map.lock(), Path::new("a/b")));
            assert_eq!(
                scope.drained_paths().collect::<Vec<_>>(),
                ["a/b", "a/b/c", "a/b/d/e"].map(Path::new)
            );
            {
                let guard = map.lock();
                // The drained entries only hold the pending token now.
                assert!(!guard.has_invalidators_in_path_or_children(Path::new("a/b")));
                assert!(!guard.has_invalidators(Path::new("a/b/c")));
                for path in ["a", "a/bc", "a/c", "z/a/b"] {
                    assert!(guard.has_invalidators(Path::new(path)));
                }
            }
            assert_eq!(scope.finish(), Finished::Done);
            assert!(
                !map.lock()
                    .has_invalidators_in_path_or_children(Path::new("a/b"))
            );
            assert_eq!(pending_count(&map, Path::new("a/b")), 0);
        })
        .await;
    }
}
