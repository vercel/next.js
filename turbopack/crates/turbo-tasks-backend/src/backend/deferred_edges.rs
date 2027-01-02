//! Deferred registration of reverse dependency edges.
//!
//! A tracked read normally locks the task being read exclusively, together with the reader, to
//! add the forward edge (on the reader) and the reverse edge (on the read task). For a task that
//! is read by many tasks at once, these exclusive locks serialize all of its readers.
//!
//! With deferred edges, a read of a resident task only takes a shared lock on it. While holding
//! it, the reader is try-locked (falling back to the normal read path when that fails), the
//! forward edge is added to the reader, and the reverse edge is buffered, indexed by read task.
//! Buffered edges are applied in batches per read task, so a hot task is locked exclusively once
//! per batch instead of once per read.
//!
//! Lock order: task lock (shared or exclusive) before the buffer's locks. Buffered edges are only
//! taken out of the buffer while the exclusive lock of their read task is held, so every edge is
//! always either buffered or in its read task:
//!
//! * A read buffers the reverse edge while holding the shared lock of the read task.
//! * Everything that needs the reverse edges of a task (a cell or output change notifying
//!   dependents, removing an outdated edge) holds the exclusive lock of the task and first takes
//!   its buffered edges ([`DeferredEdges::take_for_target`] / [`DeferredEdges::remove`]).
//! * Flushes ([`DeferredEdges::flush_own`], [`DeferredEdges::flush_all`]) take a read task's edges
//!   and add them to it while holding its exclusive lock.
//! * A snapshot applies all buffered edges inside its exclusion phase, before GC and before tasks
//!   are captured, so persisted forward and reverse edges always match. The backend also applies
//!   them when it becomes idle, so the buffer is usually empty while changes are processed.
//!
//! A read that buffered its edge before a change is therefore found by the change, and a read
//! after the change sees the new content. Evicted read tasks are restored before edges are added
//! to or taken from them.

use std::{
    cell::Cell,
    hash::{BuildHasher, BuildHasherDefault},
    mem::take,
    sync::atomic::{AtomicUsize, Ordering},
};

use parking_lot::Mutex;
use rustc_hash::{FxHashMap, FxHasher};
use smallvec::SmallVec;
use turbo_tasks::{CellKey, TaskId};

use crate::data::CellRef;

/// A reverse dependency edge that still needs to be added to the read task.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DeferredEdge {
    /// `reader` read the output of `target`.
    Output { target: TaskId, reader: TaskId },
    /// `reader` read the cell `target`.
    Cell { target: CellRef, reader: TaskId },
    /// `reader` read the key `key` of the cell `target`. Never a provisional key.
    KeyedCell {
        target: CellRef,
        key: CellKey,
        reader: TaskId,
    },
}

impl DeferredEdge {
    /// The read task, which stores the reverse edge.
    pub fn target_task(&self) -> TaskId {
        match *self {
            DeferredEdge::Output { target, .. } => target,
            DeferredEdge::Cell { target, .. } | DeferredEdge::KeyedCell { target, .. } => {
                target.task
            }
        }
    }
}

/// The edges buffered for one read task.
type TargetEdges = SmallVec<[DeferredEdge; 2]>;

/// When a thread has buffered edges for this many read tasks (or this many edges for one read
/// task), it applies them.
const FLUSH_THRESHOLD: usize = 1024;

#[repr(align(128))]
#[derive(Default)]
struct Shard(Mutex<FxHashMap<TaskId, TargetEdges>>);

/// Read tasks that a thread buffered edges for, to be flushed by that thread.
#[repr(align(128))]
#[derive(Default)]
struct Hints(Mutex<Vec<TaskId>>);

/// The buffer of deferred reverse edges, see the module docs.
pub struct DeferredEdges {
    /// Buffered edges by read task.
    shards: Box<[Shard]>,
    /// Per-thread lists of read tasks with buffered edges. An entry can be stale: its edges may
    /// have been taken already.
    hints: Box<[Hints]>,
    /// Number of buffered edges.
    len: AtomicUsize,
    next_hint_slot: AtomicUsize,
}

thread_local! {
    static HINT_SLOT: Cell<usize> = const { Cell::new(usize::MAX) };
}

impl DeferredEdges {
    pub fn new(num_workers: usize) -> Self {
        let num_workers = num_workers.max(1);
        Self {
            shards: (0..(num_workers * 8).next_power_of_two())
                .map(|_| Shard::default())
                .collect(),
            hints: (0..(num_workers * 2).next_power_of_two())
                .map(|_| Hints::default())
                .collect(),
            len: AtomicUsize::new(0),
            next_hint_slot: AtomicUsize::new(0),
        }
    }

    fn shard(&self, target: TaskId) -> &Shard {
        let hash = BuildHasherDefault::<FxHasher>::default().hash_one(target);
        // The high bits of an Fx hash are the best distributed ones.
        &self.shards[(hash >> 32) as usize & (self.shards.len() - 1)]
    }

    fn own_hints(&self) -> &Hints {
        let index = HINT_SLOT.with(|index| {
            let mut i = index.get();
            if i == usize::MAX {
                i = self.next_hint_slot.fetch_add(1, Ordering::Relaxed);
                index.set(i);
            }
            i
        });
        &self.hints[index & (self.hints.len() - 1)]
    }

    /// Buffers `edge`. Must be called while the read task is locked (shared or exclusive), see the
    /// module docs. Returns whether the caller should call [`Self::flush_own`] (after releasing
    /// all task locks).
    pub fn push(&self, edge: DeferredEdge) -> bool {
        let target = edge.target_task();
        let target_len = {
            let mut shard = self.shard(target).0.lock();
            let edges = shard.entry(target).or_default();
            edges.push(edge);
            edges.len()
        };
        self.len.fetch_add(1, Ordering::Release);
        // Hint the first edge of a read task, and every `FLUSH_THRESHOLD`th one so that a task
        // that is read a lot gets flushed.
        if target_len == 1 || target_len.is_multiple_of(FLUSH_THRESHOLD) {
            let mut hints = self.own_hints().0.lock();
            hints.push(target);
            hints.len() >= FLUSH_THRESHOLD || target_len >= FLUSH_THRESHOLD
        } else {
            false
        }
    }

    /// Whether no edges are buffered.
    pub fn is_empty(&self) -> bool {
        self.len.load(Ordering::Acquire) == 0
    }

    /// The number of buffered edges.
    pub fn len(&self) -> usize {
        self.len.load(Ordering::Acquire)
    }

    /// Applies the edges of the read tasks the current thread buffered edges for. See
    /// [`Self::flush_all`] for `apply`.
    ///
    /// Must be called without holding any task lock.
    pub fn flush_own(&self, mut apply: impl FnMut(TaskId, &mut dyn FnMut() -> Vec<DeferredEdge>)) {
        let mut targets = take(&mut *self.own_hints().0.lock());
        targets.sort_unstable();
        targets.dedup();
        for target in targets {
            apply(target, &mut || self.take_for_target(target));
        }
    }

    /// Applies all buffered edges. `apply` is called once per read task with the task's id and a
    /// function that takes its buffered edges. `apply` must lock the task exclusively, call the
    /// function while holding the lock, and add the returned edges to the task.
    ///
    /// Edges buffered concurrently may or may not be applied. Must be called without holding any
    /// task lock.
    pub fn flush_all(&self, mut apply: impl FnMut(TaskId, &mut dyn FnMut() -> Vec<DeferredEdge>)) {
        for hints in self.hints.iter() {
            hints.0.lock().clear();
        }
        for shard in self.shards.iter() {
            let targets: Vec<TaskId> = shard.0.lock().keys().copied().collect();
            for target in targets {
                apply(target, &mut || self.take_for_target(target));
            }
        }
    }

    /// Takes all buffered edges whose read task is `target`. The caller must hold the exclusive
    /// lock of `target` and add the returned edges to it.
    pub fn take_for_target(&self, target: TaskId) -> Vec<DeferredEdge> {
        if self.is_empty() {
            return Vec::new();
        }
        let Some(edges) = self.shard(target).0.lock().remove(&target) else {
            return Vec::new();
        };
        self.len.fetch_sub(edges.len(), Ordering::Release);
        edges.into_vec()
    }

    /// Removes a buffered edge, returning whether it was buffered. The caller must hold the
    /// exclusive lock of the edge's read task.
    pub fn remove(&self, edge: &DeferredEdge) -> bool {
        if self.is_empty() {
            return false;
        }
        let target = edge.target_task();
        let mut shard = self.shard(target).0.lock();
        let Some(edges) = shard.get_mut(&target) else {
            return false;
        };
        let Some(i) = edges.iter().position(|e| e == edge) else {
            return false;
        };
        edges.swap_remove(i);
        if edges.is_empty() {
            shard.remove(&target);
        }
        self.len.fetch_sub(1, Ordering::Release);
        true
    }
}

#[cfg(test)]
mod tests {
    use turbo_tasks::{CellId, TaskId, ValueTypeId};

    use super::{DeferredEdge, DeferredEdges, FLUSH_THRESHOLD};
    use crate::data::CellRef;

    fn task(id: u32) -> TaskId {
        TaskId::new(id).unwrap()
    }

    fn output(target: u32, reader: u32) -> DeferredEdge {
        DeferredEdge::Output {
            target: task(target),
            reader: task(reader),
        }
    }

    fn flush_all_collect(edges: &DeferredEdges) -> Vec<(TaskId, Vec<DeferredEdge>)> {
        let mut applied = Vec::new();
        edges.flush_all(|target, take| applied.push((target, take())));
        applied.sort_by_key(|(target, _)| *target);
        applied
    }

    #[test]
    fn push_and_flush_groups_by_target() {
        let edges = DeferredEdges::new(1);
        assert!(edges.is_empty());
        assert!(!edges.push(output(2, 10)));
        assert!(!edges.push(output(1, 11)));
        assert!(!edges.push(output(2, 12)));
        assert_eq!(edges.len(), 3);

        assert_eq!(
            flush_all_collect(&edges),
            vec![
                (task(1), vec![output(1, 11)]),
                (task(2), vec![output(2, 10), output(2, 12)]),
            ]
        );
        assert!(edges.is_empty());
        assert!(flush_all_collect(&edges).is_empty());
    }

    #[test]
    fn take_for_target_and_remove() {
        let edges = DeferredEdges::new(1);
        let cell = DeferredEdge::Cell {
            target: CellRef {
                task: task(3),
                cell: CellId::new(ValueTypeId::new(1).unwrap(), 0),
            },
            reader: task(10),
        };
        edges.push(output(1, 10));
        edges.push(cell);
        edges.push(output(1, 11));

        assert_eq!(
            edges.take_for_target(task(1)),
            vec![output(1, 10), output(1, 11)]
        );
        assert!(edges.take_for_target(task(1)).is_empty());
        assert!(!edges.remove(&output(1, 10)));
        assert!(edges.remove(&cell));
        assert!(edges.is_empty());

        // A flush of a task whose edges were taken in the meantime finds nothing (the stale hints
        // of tasks 1 and 3 find nothing either).
        edges.push(output(4, 10));
        let mut applied = Vec::new();
        edges.flush_own(|target, take| {
            if target == task(4) {
                assert_eq!(edges.take_for_target(target), vec![output(4, 10)]);
            }
            applied.push((target, take()));
        });
        assert_eq!(
            applied,
            vec![(task(1), vec![]), (task(3), vec![]), (task(4), vec![])]
        );
        assert!(edges.is_empty());
    }

    #[test]
    fn push_requests_flush_at_threshold() {
        // Many read tasks.
        let edges = DeferredEdges::new(1);
        for i in 1..FLUSH_THRESHOLD as u32 {
            assert!(!edges.push(output(i, 100_000)));
        }
        assert!(edges.push(output(FLUSH_THRESHOLD as u32, 100_000)));
        let mut count = 0;
        edges.flush_own(|_, take| count += take().len());
        assert_eq!(count, FLUSH_THRESHOLD);
        assert!(edges.is_empty());

        // One read task with many edges.
        for i in 1..FLUSH_THRESHOLD as u32 {
            assert!(!edges.push(output(1, i)));
        }
        assert!(edges.push(output(1, FLUSH_THRESHOLD as u32)));
        let mut count = 0;
        edges.flush_own(|_, take| count += take().len());
        assert_eq!(count, FLUSH_THRESHOLD);
        assert!(edges.is_empty());
    }
}
