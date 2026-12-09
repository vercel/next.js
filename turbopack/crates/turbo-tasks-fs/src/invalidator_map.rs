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

use std::{
    collections::{BTreeMap, btree_map},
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
}

impl PendingInvalidation {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(PendingState::Pending),
            finished: Condvar::new(),
        })
    }

    fn finish(&self, state: PendingState) {
        *self.state.lock() = state;
        self.finished.notify_all();
    }

    /// Blocks until the invalidation has applied its invalidators. Returns immediately if it
    /// already finished.
    ///
    /// # Panics
    ///
    /// When the invalidation unwound before it applied its invalidators: the tasks it drained
    /// might not be dirty, so returning normally would break the guarantee of the caller's
    /// invalidation.
    fn wait(&self) {
        let mut state = self.state.lock();
        while *state == PendingState::Pending {
            self.finished.wait(&mut state);
        }
        if *state == PendingState::Aborted {
            drop(state);
            panic!(
                "a concurrent invalidation of the same path panicked before applying its \
                 invalidators"
            );
        }
    }
}

/// Which entries of a map hold the token of an [`InvalidationScope`].
enum Marked {
    /// Every entry with invalidators, as marked by [`InvalidationScope::drain_all`].
    All,
    Paths(Vec<Box<Path>>),
}

/// One invalidation of a filesystem: drains invalidators from [`InvalidatorMap`]s while leaving a
/// pending token in their place, and [finishes](Self::finish) once the caller has applied them.
///
/// Usage:
/// 1. Create the scope before locking any map, so that on unwind the map guards are released before
///    the scope's [`Drop`] locks the maps again.
/// 2. Drain entries with the `drain_*` methods while holding the map guards, and collect the
///    returned invalidators.
/// 3. Drop the guards, apply the invalidators, then call [`Self::finish`].
///
/// `finish` removes the scope's token, wakes invalidations waiting for it, and then waits for the
/// tokens of other unfinished invalidations found on the drained entries. So when it returns,
/// every invalidator that was registered for those paths before draining has been applied.
///
/// This can't deadlock: a scope waits only after its own token is finished and while holding no
/// map lock, and finishing a token never waits for anything.
pub(crate) struct InvalidationScope<'a> {
    /// Allocated when the scope drains its first invalidators.
    token: Option<Arc<PendingInvalidation>>,
    marked: SmallVec<[(&'a InvalidatorMap, Marked); 3]>,
    wait_for: SmallVec<[Arc<PendingInvalidation>; 1]>,
    finished: bool,
}

impl<'a> InvalidationScope<'a> {
    pub fn new() -> Self {
        Self {
            token: None,
            marked: SmallVec::new(),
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
    pub fn drain_all(
        &mut self,
        map: &'a InvalidatorMap,
        guard: &mut LockedInvalidatorMap,
        mut f: impl FnMut(&Path, FxHashSet<Invalidator>),
    ) {
        let mut marked = false;
        for (path, entry) in guard.entries.iter_mut() {
            if let Some(invalidators) = self.drain_entry(entry) {
                // Record the cleanup before running `f`, which may unwind.
                if !marked {
                    self.marked.push((map, Marked::All));
                    marked = true;
                }
                f(path, invalidators);
            }
        }
    }

    /// Drains the entry for exactly `path` of `map`. `guard` must be the locked `map`.
    pub fn drain_path(
        &mut self,
        map: &'a InvalidatorMap,
        guard: &mut LockedInvalidatorMap,
        path: &Path,
    ) -> Option<FxHashSet<Invalidator>> {
        let entry = guard.entries.get_mut(path)?;
        let invalidators = self.drain_entry(entry)?;
        self.mark_path(map, path);
        Some(invalidators)
    }

    /// Drains the entries for `path` and all of its children in `map`. `guard` must be the
    /// locked `map`.
    pub fn drain_path_with_children(
        &mut self,
        map: &'a InvalidatorMap,
        guard: &mut LockedInvalidatorMap,
        path: &Path,
        mut f: impl FnMut(&Path, FxHashSet<Invalidator>),
    ) {
        // `Path` orders by components, so a path is immediately followed by its children.
        let mut cursor = guard.entries.lower_bound_mut(Bound::Included(path));
        while let Some((key, entry)) = cursor.next() {
            if !key.starts_with(path) {
                break;
            }
            if let Some(invalidators) = self.drain_entry(entry) {
                // Record the cleanup before running `f`, which may unwind.
                self.mark_path(map, key);
                f(key, invalidators);
            }
        }
    }

    /// Takes the invalidators of `entry`, collects the tokens of other unfinished invalidations
    /// on it, and adds this scope's token if there was anything to drain.
    fn drain_entry(&mut self, entry: &mut InvalidatorEntry) -> Option<FxHashSet<Invalidator>> {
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
            return None;
        }
        let token = self.token.get_or_insert_with(PendingInvalidation::new);
        if !entry
            .pending
            .iter()
            .any(|pending| Arc::ptr_eq(pending, token))
        {
            entry.pending.push(token.clone());
        }
        Some(take(&mut entry.invalidators))
    }

    fn mark_path(&mut self, map: &'a InvalidatorMap, path: &Path) {
        let marked = match self
            .marked
            .iter_mut()
            .find(|(marked_map, _)| std::ptr::eq(*marked_map, map))
        {
            Some((_, marked)) => marked,
            None => {
                self.marked.push((map, Marked::Paths(Vec::new())));
                &mut self.marked.last_mut().unwrap().1
            }
        };
        if let Marked::Paths(paths) = marked {
            paths.push(Box::from(path));
        }
    }

    /// Removes this scope's token from the marked entries (keeping their newly registered
    /// invalidators and other invalidations' tokens) and wakes the waiters.
    fn release(&mut self, state: PendingState) {
        let Some(token) = &self.token else {
            // Nothing was drained, so no entry holds a token of this scope.
            return;
        };
        for (map, marked) in take(&mut self.marked) {
            let mut guard = map.lock();
            match marked {
                Marked::All => guard.entries.retain(|_, entry| {
                    entry.remove_token(token);
                    !entry.is_empty()
                }),
                Marked::Paths(paths) => {
                    for path in paths {
                        if let btree_map::Entry::Occupied(mut entry) = guard.entries.entry(path) {
                            entry.get_mut().remove_token(token);
                            if entry.get().is_empty() {
                                entry.remove();
                            }
                        }
                    }
                }
            }
        }
        token.finish(state);
    }

    /// Call once the drained invalidators have been applied. Releases this scope's token, then
    /// waits for the other unfinished invalidations of the drained paths.
    ///
    /// # Panics
    ///
    /// When one of those other invalidations unwound before applying its invalidators.
    pub fn finish(mut self) {
        self.release(PendingState::Done);
        self.finished = true;
        for pending in take(&mut self.wait_for) {
            pending.wait();
        }
    }
}

impl Drop for InvalidationScope<'_> {
    fn drop(&mut self) {
        if !self.finished {
            // Unwinding before the invalidators were applied: wake the waiters, but tell them
            // that the drained tasks might not be dirty.
            self.release(PendingState::Aborted);
        }
    }
}

#[cfg(test)]
mod tests {
    use std::path::Path;

    use turbo_tasks::TurboTasks;
    use turbo_tasks_backend::{BackendOptions, TurboTasksBackend, noop_backing_storage};

    use super::*;

    fn pending_count(map: &InvalidatorMap, path: &Path) -> usize {
        map.lock()
            .entries
            .get(path)
            .map_or(0, |entry| entry.pending.len())
    }

    #[test]
    fn waiting_for_a_finished_token_returns_immediately() {
        let token = PendingInvalidation::new();
        token.finish(PendingState::Done);
        token.wait();
    }

    #[test]
    #[should_panic(expected = "panicked before applying its invalidators")]
    fn waiting_for_an_aborted_token_panics() {
        let token = PendingInvalidation::new();
        token.finish(PendingState::Aborted);
        token.wait();
    }

    /// Finishing removes only the finishing scope's token and keeps invalidators registered after
    /// it drained the entry. The entry is removed once nothing is left.
    #[cfg(not(miri))]
    #[tokio::test]
    async fn finishing_keeps_new_invalidators_and_other_tokens() {
        let tt = TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        tt.run_once(async move {
            let map = InvalidatorMap::new();
            let path = Path::new("root/file");
            let invalidator = turbo_tasks::get_invalidator().unwrap();
            map.insert(Arc::new(path.to_path_buf()), invalidator);

            let mut a = InvalidationScope::new();
            assert!(a.drain_path(&map, &mut map.lock(), path).is_some());
            assert!(!map.lock().has_invalidators(path));
            assert_eq!(pending_count(&map, path), 1);

            map.insert(Arc::new(path.to_path_buf()), invalidator);
            let mut b = InvalidationScope::new();
            assert!(b.drain_path(&map, &mut map.lock(), path).is_some());
            assert_eq!(pending_count(&map, path), 2);

            // Registered after both drained the entry.
            map.insert(Arc::new(path.to_path_buf()), invalidator);
            a.finish();
            assert!(map.lock().has_invalidators(path));
            assert_eq!(pending_count(&map, path), 1);

            // B waits for A, which is finished.
            b.finish();
            assert!(map.lock().has_invalidators(path));
            assert_eq!(pending_count(&map, path), 0);

            let mut c = InvalidationScope::new();
            assert!(c.drain_path(&map, &mut map.lock(), path).is_some());
            c.finish();
            assert!(map.lock().is_empty());
            anyhow::Ok(())
        })
        .await
        .unwrap();
    }

    /// A full drain that unwinds from its callback still removes its token from every entry, so
    /// later invalidations of those paths don't wait for (and panic on) the aborted one.
    #[cfg(not(miri))]
    #[tokio::test]
    async fn unwinding_from_drain_all_removes_the_token() {
        let tt = TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        tt.run_once(async move {
            let map = InvalidatorMap::new();
            let invalidator = turbo_tasks::get_invalidator().unwrap();
            for path in ["a", "b"] {
                map.insert(Arc::new(PathBuf::from(path)), invalidator);
            }

            let unwound = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
                let mut scope = InvalidationScope::new();
                scope.drain_all(&map, &mut map.lock(), |_, _| panic!("reason failed"));
            }));
            assert!(unwound.is_err());
            assert_eq!(pending_count(&map, Path::new("a")), 0);
            assert_eq!(pending_count(&map, Path::new("b")), 0);

            map.insert(Arc::new(PathBuf::from("a")), invalidator);
            let mut scope = InvalidationScope::new();
            assert!(
                scope
                    .drain_path(&map, &mut map.lock(), Path::new("a"))
                    .is_some()
            );
            scope.finish();
            anyhow::Ok(())
        })
        .await
        .unwrap();
    }

    /// Draining a path with children drains exactly the path and its descendants, and only the
    /// entries with invalidators count as tracked.
    #[cfg(not(miri))]
    #[tokio::test]
    async fn drain_path_with_children_selects_descendants() {
        let tt = TurboTasks::new(TurboTasksBackend::new(
            BackendOptions::default(),
            noop_backing_storage(),
        ));
        tt.run_once(async move {
            let map = InvalidatorMap::new();
            let invalidator = turbo_tasks::get_invalidator().unwrap();
            for path in ["a", "a/b", "a/b/c", "a/b/d/e", "a/bc", "a/c", "z/a/b"] {
                map.insert(Arc::new(PathBuf::from(path)), invalidator);
            }
            assert!(
                map.lock()
                    .has_invalidators_in_path_or_children(Path::new("a/b"))
            );

            let mut scope = InvalidationScope::new();
            let mut drained = Vec::new();
            scope.drain_path_with_children(&map, &mut map.lock(), Path::new("a/b"), |path, _| {
                drained.push(path.to_path_buf())
            });
            assert_eq!(
                drained,
                ["a/b", "a/b/c", "a/b/d/e"].map(PathBuf::from).to_vec()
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
            scope.finish();
            assert!(
                !map.lock()
                    .has_invalidators_in_path_or_children(Path::new("a/b"))
            );
            assert_eq!(pending_count(&map, Path::new("a/b")), 0);
            anyhow::Ok(())
        })
        .await
        .unwrap();
    }
}
