//! Maintenance of the aggregation tree (`upper` / `followers` edges).
//!
//! # GC invariant: no aggregation edge may point at a GC-deleted task
//!
//! [`crate::backend::gc`] soft-deletes a task (`deleted` flag) and then removes all its outgoing
//! edges. For this to be correct all 'incoming edges' must be gone.  However GC is a highly
//! concurrent process. The snapshot waits for graph updates to finish before running GC. To assist
//! with GC aggregation updates need to be defensive about running on deleted tasks and also assist
//! GC by telling the context whenever an aggregation update queue operation may make a task
//! collectible (via [`ExecuteContext::note_maybe_collectible`] on `1->0` transitions), and also
//! as a safety check we [`TaskGuard::assert_not_deleted`] on every +1 transition
//!
//! # Removals that overtake additions: follower debt
//!
//! An edge between an upper task `U` and a task `F` is stored either as an inner edge
//! (`F.upper[U]`, unsigned) or as a follower edge (`U.followers[F]`, signed). Updates only lock one
//! or two tasks at a time and propagate through the graph as queued jobs, so the removal of an edge
//! can be processed before its addition. Within one queue removals wait for the queued additions
//! (see [`AggregationUpdateQueue`]), but the addition may be in another queue or generated later.
//!
//! Such a removal doesn't wait for the addition. It records *debt*: a negative follower count. Only
//! `U.followers` can be negative, `F.upper` never is. Only counts `> 0` are real edges: readers of
//! followers (e.g. [`get_followers`]) ignore debt, and side effects (aggregated data, follower
//! propagation, active counts) only happen when a count crosses between `<= 0` and `> 0` (see
//! [`crate::backend::operation::aggregation_edge`]). Outgoing follower bookkeeping is not a GC
//! reference: negative followers do not pin their owning upper. If the assumption below holds, no
//! debt is left once all updates are processed. Removing the last raw debt entry still reports
//! possible collectibility, separately from semantic edge effects.
//!
//! A removal (`inner_of_upper(s)_lost_follower(s)`):
//! 1. Locks `F`. If `F.upper[U] > 0`, it decrements that inner edge.
//! 2. Otherwise it locks `U` and decrements `U.followers[F]`, possibly below zero.
//! 3. If that left debt, it locks `F` again and pushes a `BalanceEdge` when `F.upper[U] > 0` now.
//!
//! An addition (`inner_of_upper(s)_has_new_follower(s)`) always locks `U` first to read its
//! aggregation number:
//! - If `U.followers[F]` is debt, the addition is applied to the follower side, which pays the
//!   debt. If that makes the follower edge appear on the wrong side, a `BalanceEdge` is pushed.
//! - After it made an inner edge `F.upper[U]` appear, it locks `U` again and pushes a `BalanceEdge`
//!   when `U.followers[F]` is debt.
//!
//! The handlers for one or several uppers or followers share helpers for these steps:
//! - **Removal:** `remove_inner_edges` (step 1), then `on_inner_edges_disappeared`;
//!   `remove_follower_edges` (steps 2 and 3).
//! - **Addition:** `follower_add_side` and `add_follower_edge` (the follower side);
//!   `add_inner_edge`, then `on_inner_edges_appeared` (the inner side and the lock of `U` again).
//!
//! The handler for several followers locks `U` only once for all new inner edges
//! (`on_inner_edges_appeared_on_upper`).
//!
//! Debt and an inner edge can only coexist when an addition and a removal of the same edge run
//! concurrently. Both write their side first and read the other side afterwards, each under the
//! respective task lock (removal: write `U`, read `F`; addition: write `F`, read `U`). If the split
//! survives intervening operations, at least one sees the other's write and pushes a `BalanceEdge`.
//! Another update may already have paid the debt or removed the inner edge. `balance_edge` locks
//! both tasks and nets the debt against the inner count (see
//! [`crate::backend::operation::aggregation_edge::net_debt`]).
//!
//! ## Assumption: every debt is eventually paid
//!
//! Debt is only valid if the matching addition is eventually generated and processed. Producers
//! must push edge additions into a queue that their operation executes to completion. This is a
//! requirement on the producers, separate from GC and snapshot exclusion. Production drains
//! are synchronous (no async cancellation point) and abort on panic rather than returning a partial
//! graph to a per-task panic catcher. This does not protect jobs abandoned before a drain starts.
//! If an addition is lost, the debt stays and a later, logically unrelated addition of the same
//! task pair silently pays it instead of creating the edge. That can leave a missing edge and skew
//! propagation. Unlike the previous retry loop, which panicked when the addition never arrived,
//! nothing reports this unless the `verify_aggregation_graph` feature is enabled; its stop-time
//! check reports residual debt on restored resident tasks.
//!
//! # Removals of followers that are still being added: pending additions
//!
//! Debt handles a removal of an edge that overtakes the addition *of the same path*, as long as
//! the follower has no other edge to the upper. Follower counts are shared between paths, though:
//! `F.upper[U]` (or `U.followers[F]`) counts all paths from `U` to `F`. A removal that overtakes
//! the addition of its path instead decrements the count of *another* path. While the addition is
//! still queued, `F` then disappears from `U` even though it's still reachable from it: `U` loses
//! its aggregated data, including its dirty container. That makes a strongly consistent read of `U`
//! return too early, before `F` is clean, and miss `F`'s collectibles.
//!
//! This happens when a task `X` publishes followers while holding its lock (it adds them to its
//! own children or followers) but adds them to its uppers only after releasing it, in a job. When
//! `X` is detached from an upper in the meantime, the removal uses `X`'s followers, which include
//! the published ones. The producers are:
//! - a leaf task that connects new children (`connect_children`),
//! - a task that becomes inner of an upper and adds its followers to it (step 6e),
//! - an upper that gets a new follower and adds it to its own uppers (steps 3c to 3e).
//!
//! To prevent this, `X` counts each published follower as *pending* under its lock
//! (`pending_follower_additions`, see [`crate::data::PendingFollowerAdditions`]). The queue that
//! applies the addition counts it as well (`pending_additions`), and settles it once the queue has
//! no other work left, so after the addition was fully (recursively) applied: it locks `X` once
//! and decrements the counts. A removal of followers of `X` from its uppers locks `X` to snapshot
//! its followers, and checks the counts at the same time: the removal of a follower that has a
//! pending addition is *parked* on `X` instead, per upper. The other followers are removed right
//! away. When no addition of the follower is pending anymore, the queue that settled the last one
//! queues the parked removals, so they remove the edges of `X`'s path after they were added. The
//! follower stays in the upper the whole time, which can only temporarily count it once more.
//! A parked removal also waits for additions of its follower that are published later, and for
//! the removal of the follower from any upper, not only from those that the addition goes to.
//! Both only delay it.
//!
//! The detaching operation can finish before its parked removals ran. They run in the operation
//! that settles the follower's last pending addition, which can be a later operation if additions
//! of the same follower keep overlapping. Each operation executes its queue to completion (see the
//! assumption above), so once no addition of the follower is pending anymore, the operation that
//! made the count zero runs the parked removals before it ends. The pending counts and parked
//! removals are only kept in memory, and a task with any of them can't be evicted. A snapshot
//! waits for all operations, so there are none while it runs, except for those of the GC, which
//! runs during the snapshot and executes its queues to completion too.
//!
//! This keeps the edge counts right, but not the dirty containers of the uppers while the
//! follower's own followers are still being added by another path's operation. When a second path
//! to the follower only increments its existing edge, it relies on the first path's operation to
//! add the follower's followers. If the first path's dirty publisher is detached
//! before that, the upper can be clean while a dirty task in its subgraph hasn't reached it yet.
//! This isn't handled yet (see the `second_path_*` tests).

use std::{
    cmp::max,
    collections::{VecDeque, hash_map::Entry as HashMapEntry},
    hash::Hash,
    mem::{swap, take},
    num::NonZeroU32,
};

use indexmap::map::Entry;
use ringmap::RingSet;
use rustc_hash::{FxBuildHasher, FxHashMap, FxHashSet};
use smallvec::{SmallVec, smallvec};
#[cfg(feature = "trace_aggregation_update_queue")]
use tracing::span::Span;
#[cfg(any(
    feature = "trace_aggregation_update",
    feature = "trace_find_and_schedule"
))]
use tracing::trace_span;
#[cfg(feature = "task_dirty_cause")]
use turbo_tasks::TaskDirtyCause;
use turbo_tasks::{FxIndexMap, TaskExecutionReason, TaskId, TaskPriority, event::EventDescription};

use crate::{
    backend::{
        TaskDataCategory,
        counter_map::CounterMap,
        operation::{
            ExecuteContext, TaskGuard,
            aggregation_edge::{
                EdgeSide, EdgeTransition, FollowerCountChange, apply_follower_delta,
                edge_balance_side, edge_write_side, follower_delta, net_debt,
            },
            invalidate::{TasksToSchedule, make_task_dirty_without_scheduling},
        },
        storage_schema::{ActivenessAccessors, TaskStorageAccessors},
    },
    data::{AggregationNumber, CollectibleRef, CollectiblesRef},
    utils::swap_retain,
};

type FxRingSet<T> = RingSet<T, FxBuildHasher>;

pub const LEAF_NUMBER: u32 = 16;
const MAX_COUNT_BEFORE_YIELD: usize = 1000;
/// Batch size for find_and_schedule processing. These jobs are cheaper than aggregation
/// updates (they only read task metadata and optionally schedule a task), so we can process more
/// of them per `process()` call before yielding.
const FIND_AND_SCHEDULE_BATCH_SIZE: usize = 10000;
const MAX_UPPERS_FOLLOWER_PRODUCT: usize = 31;
/// Maximum number of `OptimizeJob`s held in the in-memory `optimize_queue` at one time.
/// When this is reached, further pushes are dropped and the affected tasks have their
/// `optimization_pending` flag set so the work is recovered later by
/// `check_optimization_pending`.
const MAX_OPTIMIZE_QUEUE_SIZE: usize = 10000;
/// Maximum number of optimizations executed by a single `AggregationUpdateQueue` instance
/// over its lifetime. Once exhausted, queued and newly pushed `OptimizeJob`s are dropped
/// the same way as when `MAX_OPTIMIZE_QUEUE_SIZE` is reached.
const MAX_OPTIMIZATIONS_PER_QUEUE: usize = 1000;
#[cfg(not(feature = "trace_aggregation_update"))]
const AGGREGATION_UPDATE_CATEGORY: TaskDataCategory = TaskDataCategory::Meta;
#[cfg(feature = "trace_aggregation_update")]
const AGGREGATION_UPDATE_CATEGORY: TaskDataCategory = TaskDataCategory::All;

type TaskIdVec = SmallVec<[TaskId; 4]>;
type TaskIdWithCountVec = SmallVec<[(TaskId, u32); 2]>;
/// Collectible count changes of an [`AggregatedDataUpdate`]. Most updates change a single
/// collectible, so one entry is stored inline.
pub type CollectiblesUpdateVec = SmallVec<[(CollectibleRef, i32); 1]>;

/// Returns true, when a node is aggregating its children and a partial subgraph.
pub fn is_aggregating_node(aggregation_number: u32) -> bool {
    aggregation_number >= LEAF_NUMBER
}

/// Returns true, when a node is aggregating the whole subgraph.
pub fn is_root_node(aggregation_number: u32) -> bool {
    aggregation_number == u32::MAX
}

/// Whether the task counts as dirty for strongly consistent reads, i.e. as a dirty container that
/// is not clean in the current session in all of its uppers.
fn is_effectively_dirty(task: &TaskGuard<'_>) -> bool {
    task.is_dirty().is_some() || task.has_dirty_containers()
}

/// Delayed collectible propagation: decides which collectible changes of `update`, an update of
/// the contribution of `task` to its uppers, are sent now. Must be called under the lock of `task`,
/// after its dirty state has been updated, for every outgoing update of the task that changes
/// collectibles or can make the task clean.
///
/// - While the task is dirty (itself or through its children), the collectible changes are moved
///   into the task's `pending_collectibles`, where positive and negative changes of the same
///   collectible cancel out. Only the dirty state part of `update` is sent. This also applies when
///   the task has no uppers yet: a task that is executing can temporarily have many collectibles
///   that it removes again before it's clean, and these shouldn't be propagated.
/// - Once the task is clean, the pending changes are netted with the changes of `update` and added
///   to it, so `update` stays normalized (one entry per collectible). The update that makes the
///   task clean always passes here, so they are sent together with it. Without uppers, the update
///   isn't sent, which drops the pending changes: nobody has seen the contribution.
///
/// A dirty subgraph often changes the same collectibles back and forth before it is clean again,
/// e.g. a task that takes the collectibles of a recomputed child cancels the child's changes when
/// it re-executes. Delaying the changes avoids propagating them through all uppers twice.
///
/// This keeps the invariant that a task with pending collectibles is a dirty container (not clean
/// in the current session) in all its uppers, so these uppers aren't clean either. A strongly
/// consistent read waits until the task it reads is clean, so it never misses pending changes.
/// Collectibles are only stable after a strongly consistent read of their source: a read that
/// isn't strongly consistent may miss changes that are still pending in the dirty subgraph.
///
/// [`AggregatedDataUpdate::from_task`] subtracts the pending changes, so that new and removed
/// uppers see the same contribution as the existing uppers.
pub fn stage_outgoing_collectibles(task: &mut TaskGuard<'_>, update: &mut AggregatedDataUpdate) {
    let has_pending = !task.is_pending_collectibles_empty();
    if update.collectibles_update.is_empty() && !has_pending {
        return;
    }
    let is_dirty = is_effectively_dirty(task);
    if !is_dirty && !has_pending {
        // Clean and nothing pending: send the changes as they are.
        return;
    }
    for (collectible, count) in take(&mut update.collectibles_update) {
        let _ = task.update_pending_collectibles_count(collectible, count);
    }
    if !is_dirty && let Some(pending) = task.take_pending_collectibles() {
        update.collectibles_update.extend(pending);
    }
}

/// Checks the invariant of delayed collectible propagation for `task_id` (see
/// [`stage_outgoing_collectibles`]): a task with pending collectibles is effectively dirty and is
/// listed as an effectively dirty container (dirty, not clean in the current session) in every
/// upper. Used by `verify_aggregation_graph`, which runs while the graph is idle.
#[cfg(any(test, feature = "verify_aggregation_graph"))]
pub fn check_pending_collectibles_invariant(
    ctx: &mut ExecuteContext<'_>,
    task_id: TaskId,
) -> Result<(), String> {
    let (pending, is_dirty, upper_ids) = {
        let task = ctx.task(task_id, TaskDataCategory::Meta);
        if task.is_pending_collectibles_empty() {
            return Ok(());
        }
        (
            task.pending_collectibles_len(),
            is_effectively_dirty(&task),
            get_uppers(&task),
        )
    };
    if !is_dirty {
        return Err(format!(
            "Task {task_id} has {pending} pending collectibles, but is not dirty"
        ));
    }
    for upper_id in upper_ids {
        let upper = ctx.task(upper_id, TaskDataCategory::Meta);
        let dirty = upper
            .get_aggregated_dirty_containers(&task_id)
            .copied()
            .unwrap_or_default();
        let clean = upper
            .get_aggregated_current_session_clean_containers(&task_id)
            .copied()
            .unwrap_or_default();
        if dirty <= 0 || dirty <= clean {
            return Err(format!(
                "Task {task_id} has {pending} pending collectibles, but is not a dirty container \
                 of its upper {upper_id} (dirty count {dirty}, current session clean count \
                 {clean})"
            ));
        }
    }
    Ok(())
}

/// Returns a list of tasks that are considered as "following" the task.
fn get_followers_with_aggregation_number(
    task: &TaskGuard<'_>,
    aggregation_number: u32,
) -> TaskIdVec {
    if is_aggregating_node(aggregation_number) {
        iter_positive_followers(task).collect()
    } else {
        task.iter_children().collect()
    }
}

/// Returns a list of tasks that are considered as "following" the task. The current tasks is not
/// aggregating over the follower tasks and they should be aggregated by all upper tasks.
fn get_followers(task: &TaskGuard<'_>) -> TaskIdVec {
    get_followers_with_aggregation_number(task, get_aggregation_number(task))
}

/// Iterates the real follower edges of a task, skipping debt (counts `<= 0`).
fn iter_positive_followers<'a>(task: &'a TaskGuard<'_>) -> impl Iterator<Item = TaskId> + 'a {
    task.iter_followers()
        .filter_map(|(&id, &count)| (count > 0).then_some(id))
}

/// Returns the follower count of `U.followers[F]`, `0` when there is no entry.
fn follower_count(upper: &TaskGuard<'_>, follower_id: TaskId) -> i32 {
    upper
        .get_followers(&follower_id)
        .copied()
        .unwrap_or_default()
}

/// Whether `U.followers[F]` is debt, i.e. removals of the edge were processed before its addition.
fn has_follower_debt(upper: &TaskGuard<'_>, follower_id: TaskId) -> bool {
    follower_count(upper, follower_id) < 0
}

/// Applies `delta` to `U.followers[F]`. The caller holds the lock of `upper` and handles the
/// returned transition. This is the only place that writes follower counts, except for
/// `balance_edge` which moves whole counts.
///
/// # Panics
///
/// When the count overflows, which would be a logic error.
fn update_follower_count(
    upper: &mut TaskGuard<'_>,
    follower_id: TaskId,
    delta: i32,
) -> FollowerCountChange {
    let upper_id = upper.id();
    let mut change = FollowerCountChange { old: 0, new: 0 };
    upper.update_followers(follower_id, |old| {
        let old = old.unwrap_or_default();
        change = apply_follower_delta(old, delta).unwrap_or_else(|| {
            panic!("follower count of {follower_id} in {upper_id} overflows ({old} + {delta})")
        });
        (change.new != 0).then_some(change.new)
    });
    change
}

/// Addition step 3: the side on which an addition of the edge between the locked `upper` and
/// `follower_id` is written. `write_side` is the side [`edge_write_side`] chose from the
/// aggregation numbers.
///
/// Debt of the edge is paid on the follower side, even when the edge should be an inner edge (see
/// module docs).
fn follower_add_side(upper: &TaskGuard<'_>, write_side: EdgeSide, follower_id: TaskId) -> EdgeSide {
    if write_side == EdgeSide::Follower || has_follower_debt(upper, follower_id) {
        EdgeSide::Follower
    } else {
        EdgeSide::Inner
    }
}

/// Addition step 6a: adds the inner edge `F.upper[U]` with `count` under the lock of `follower`.
/// Returns whether the inner edge is new; then it continues with
/// [`AggregationUpdateQueue::on_inner_edges_appeared`].
fn add_inner_edge(
    follower: &mut TaskGuard<'_>,
    upper_id: TaskId,
    count: u32,
    operation: &str,
) -> bool {
    follower.assert_not_deleted(operation);
    follower.update_upper_count(upper_id, count)
}

/// Returns a list of tasks that are considered as "upper" tasks of the task. The upper tasks are
/// aggregating over the task.
pub fn get_uppers(task: &TaskGuard<'_>) -> TaskIdVec {
    task.iter_upper().map(|(&id, _count)| id).collect()
}

/// Acquires a `Meta`-category guard for `task_id` and sets `optimization_pending`. Used in
/// the optimize-queue drop paths when the caller doesn't already hold a guard for the task.
fn lock_and_mark_optimization_pending(ctx: &mut ExecuteContext<'_>, task_id: TaskId) {
    let mut task = ctx.task(task_id, TaskDataCategory::Meta);
    task.set_optimization_pending(true);
}

/// Returns the aggregation number of the task.
pub fn get_aggregation_number(task: &TaskGuard<'_>) -> u32 {
    task.get_aggregation_number()
        .map(|a| a.effective)
        .unwrap_or_default()
}

/// Input for computing how a task's dirty/clean state change affects the aggregated counters of
/// its upper nodes.
#[derive(Debug)]
pub struct ComputeDirtyAndCleanUpdate {
    pub old_dirty_container_count: i32,
    pub new_dirty_container_count: i32,
    pub old_current_session_clean_container_count: i32,
    pub new_current_session_clean_container_count: i32,
    pub old_self_dirty: bool,
    pub new_self_dirty: bool,
    pub old_current_session_self_clean: bool,
    pub new_current_session_self_clean: bool,
}

/// The computed delta to propagate to the upper nodes in the aggregation tree.
pub struct ComputeDirtyAndCleanUpdateResult {
    pub dirty_count_update: i32,
    pub current_session_clean_update: i32,
}

impl ComputeDirtyAndCleanUpdate {
    pub fn compute(self) -> ComputeDirtyAndCleanUpdateResult {
        let ComputeDirtyAndCleanUpdate {
            old_dirty_container_count,
            new_dirty_container_count,
            old_current_session_clean_container_count,
            new_current_session_clean_container_count,
            old_self_dirty,
            new_self_dirty,
            old_current_session_self_clean,
            new_current_session_self_clean,
        } = self;
        let was_dirty_without_clean = old_self_dirty || old_dirty_container_count > 0;
        let is_dirty_without_clean = new_self_dirty || new_dirty_container_count > 0;
        let was_dirty = old_self_dirty && !old_current_session_self_clean
            || old_dirty_container_count > 0
                && old_dirty_container_count > old_current_session_clean_container_count;
        let is_dirty = new_self_dirty && !new_current_session_self_clean
            || new_dirty_container_count > 0
                && new_dirty_container_count > new_current_session_clean_container_count;
        let was_flagged_clean = was_dirty_without_clean && !was_dirty;
        let is_flagged_clean = is_dirty_without_clean && !is_dirty;

        fn before_after_to_diff_value(before: bool, after: bool) -> i32 {
            match (before, after) {
                (true, false) => -1,
                (false, true) => 1,
                _ => 0,
            }
        }
        let dirty_count_update =
            before_after_to_diff_value(was_dirty_without_clean, is_dirty_without_clean);
        let current_session_clean_update =
            before_after_to_diff_value(was_flagged_clean, is_flagged_clean);

        ComputeDirtyAndCleanUpdateResult {
            dirty_count_update,
            current_session_clean_update,
        }
    }
}

impl ComputeDirtyAndCleanUpdateResult {
    pub fn aggregated_update(&self, task_id: TaskId) -> Option<AggregatedDataUpdate> {
        if self.dirty_count_update != 0 || self.current_session_clean_update != 0 {
            Some(AggregatedDataUpdate::new().dirty_container_update(
                task_id,
                self.dirty_count_update,
                self.current_session_clean_update,
            ))
        } else {
            None
        }
    }
}

/// Payload of [`AggregationUpdateJob::InnerOfUppersHasNewFollowers`]: notifies the upper nodes
/// `upper_ids` that one of their inner tasks has the new followers `new_follower_ids`.
#[derive(Clone, Debug)]
pub struct InnerOfUppersHasNewFollowersJob {
    pub upper_ids: TaskIdVec,
    pub new_follower_ids: TaskIdVec,
}

impl From<InnerOfUppersHasNewFollowersJob> for AggregationUpdateJob {
    fn from(job: InnerOfUppersHasNewFollowersJob) -> Self {
        AggregationUpdateJob::InnerOfUppersHasNewFollowers(Box::new(job))
    }
}

/// Payload of [`AggregationUpdateJob::InnerOfUppersLostFollowers`]: notifies the upper nodes
/// `upper_ids` that one of their inner tasks has lost the followers `lost_follower_ids`.
#[derive(Clone, Debug)]
pub struct InnerOfUppersLostFollowersJob {
    pub upper_ids: TaskIdVec,
    pub lost_follower_ids: TaskIdVec,
}

impl From<InnerOfUppersLostFollowersJob> for AggregationUpdateJob {
    fn from(job: InnerOfUppersLostFollowersJob) -> Self {
        AggregationUpdateJob::InnerOfUppersLostFollowers(Box::new(job))
    }
}

/// Payload of [`AggregationUpdateJob::AggregatedDataUpdate`]: propagates an aggregated data
/// update to the upper nodes `upper_ids`.
#[derive(Clone, Debug)]
pub struct AggregatedDataUpdateJob {
    pub upper_ids: TaskIdVec,
    pub update: AggregatedDataUpdate,
}

impl From<AggregatedDataUpdateJob> for AggregationUpdateJob {
    fn from(job: AggregatedDataUpdateJob) -> Self {
        AggregationUpdateJob::AggregatedDataUpdate(Box::new(job))
    }
}

/// A job in the job queue for updating something in the aggregated graph.
#[derive(Clone, Debug)]
pub enum AggregationUpdateJob {
    /// Update the aggregation number of a task. This might result in balancing needed to update
    /// "upper" and "follower" edges.
    UpdateAggregationNumber {
        task_id: TaskId,
        base_aggregation_number: u32,
        distance: Option<NonZeroU32>,
    },
    /// Notifies multiple upper tasks that one of its inner tasks has a new follower.
    InnerOfUppersHasNewFollower {
        upper_ids: TaskIdVec,
        new_follower_id: TaskId,
    },
    /// Notifies multiple upper tasks that one of its inner tasks has a new follower.
    InnerOfUppersHasNewFollowerWithCount {
        upper_ids: TaskIdWithCountVec,
        new_follower_id: TaskId,
    },
    /// Notifies an upper task that one of its inner tasks has new followers.
    InnerOfUpperHasNewFollowers {
        upper_id: TaskId,
        new_follower_ids: TaskIdVec,
    },
    /// Notifies an upper task that one of its inner tasks has new followers.
    InnerOfUpperHasNewFollowersWithCount {
        upper_id: TaskId,
        new_follower_ids: TaskIdWithCountVec,
    },
    /// Notifies multiple upper tasks that one of its inner tasks has new followers.
    InnerOfUppersHasNewFollowers(Box<InnerOfUppersHasNewFollowersJob>),
    /// Notifies multiple upper tasks that one of its inner tasks has lost a follower.
    InnerOfUppersLostFollower {
        upper_ids: TaskIdVec,
        lost_follower_id: TaskId,
    },
    /// Notifies multiple upper tasks that one of its inner tasks has lost followers.
    InnerOfUppersLostFollowers(Box<InnerOfUppersLostFollowersJob>),
    /// Notifies an upper task that one of its inner tasks has lost followers.
    InnerOfUpperLostFollowers {
        upper_id: TaskId,
        lost_follower_ids: TaskIdVec,
    },
    /// Adjust the persistent `parent_count` of each task in `task_ids` by `delta`
    AdjustParentCount { task_ids: TaskIdVec, delta: i32 },
    /// Adjust the session-only `transient_ref_count` of each task in `task_ids` by `delta`
    AdjustTransientRefCount { task_ids: TaskIdVec, delta: i32 },
    /// Notifies an upper task about changed data from an inner task.
    AggregatedDataUpdate(Box<AggregatedDataUpdateJob>),
    /// Invalidates tasks that are dependent on a collectible type of `collectibles_task`.
    InvalidateDueToCollectiblesChange {
        task_ids: TaskIdVec,
        /// The task whose (aggregated) collectibles changed, i.e. the task the dependents read.
        collectibles_task: TaskId,
        collectible_type: turbo_tasks::TraitTypeId,
    },
    /// Increases the active counter of the task
    IncreaseActiveCount {
        task: TaskId,
        release_construction_ref: bool,
    },
    /// Increases the active counters of the tasks
    IncreaseActiveCounts { task_ids: TaskIdVec },
    /// Decreases the active counter of the task
    DecreaseActiveCount { task: TaskId },
    /// Decreases the active counters of the tasks
    DecreaseActiveCounts { task_ids: TaskIdVec },
    /// Balances the edges of the graph. This checks if the graph invariant is still met for this
    /// edge and coverts a upper edge to a follower edge or vice versa. Balancing might triggers
    /// more changes to the structure.
    BalanceEdge { upper_id: TaskId, task_id: TaskId },
}

impl AggregationUpdateJob {
    /// Whether this job removes aggregation edges. These jobs are deferred to the removal queue
    /// of [`AggregationUpdateQueue`] (see its docs).
    fn is_edge_removal(&self) -> bool {
        matches!(
            self,
            AggregationUpdateJob::InnerOfUppersLostFollower { .. }
                | AggregationUpdateJob::InnerOfUppersLostFollowers(_)
                | AggregationUpdateJob::InnerOfUpperLostFollowers { .. }
        )
    }

    /// Creates a job that sends `update` to the uppers of `task`. Callers that send collectible
    /// changes or can make the task clean must pass `update` through
    /// [`stage_outgoing_collectibles`] first.
    pub fn data_update(
        task: &mut TaskGuard<'_>,
        update: AggregatedDataUpdate,
    ) -> Option<AggregationUpdateJob> {
        if update.is_empty() {
            return None;
        }
        let upper_ids: SmallVec<_> = get_uppers(task);
        if !upper_ids.is_empty() {
            Some(
                AggregatedDataUpdateJob {
                    upper_ids,
                    update: update.clone(),
                }
                .into(),
            )
        } else {
            None
        }
    }
}

#[derive(Clone, Copy, Debug)]
struct DirtyContainerUpdate {
    task_id: TaskId,
    dirty_count: i32,
    current_session_clean_count: i32,
}

/// Combines the entries of a collectibles update into one summed count per collectible and drops
/// the collectibles whose counts sum to zero. Used by [`AggregatedDataUpdate::optimize`]; generic
/// so it can be tested without real collectibles.
///
/// The order of the result is unspecified. Counts are added without overflow checks; their sum is
/// not expected to overflow.
fn sum_collectibles_update<K: Hash + Eq + Copy>(
    mut update: SmallVec<[(K, i32); 1]>,
) -> SmallVec<[(K, i32); 1]> {
    if update.len() < 2 {
        update.retain(|&mut (_, count)| count != 0);
        return update;
    }
    let mut sums: FxHashMap<K, i32> =
        FxHashMap::with_capacity_and_hasher(update.len(), FxBuildHasher);
    for (key, count) in update.drain(..) {
        *sums.entry(key).or_insert(0) += count;
    }
    // Reuses the allocation of `update`, which is at least as large as the result.
    update.extend(sums.into_iter().filter(|&(_, count)| count != 0));
    update
}

/// Aggregated data update.
#[derive(Default, Clone, Debug)]
pub struct AggregatedDataUpdate {
    /// One of the inner tasks has changed its dirty state or aggregated dirty state.
    dirty_container_update: Option<DirtyContainerUpdate>,
    /// One of the inner tasks has changed its collectibles count or aggregated collectibles count.
    collectibles_update: CollectiblesUpdateVec,
}

impl AggregatedDataUpdate {
    /// Derives an `AggregatedDataUpdate` from a task. This is used when a task is connected to an
    /// upper task.
    fn from_task(task: &mut TaskGuard<'_>) -> Self {
        let aggregation = get_aggregation_number(task);
        let mut dirty_count = 0;
        let mut current_session_clean_count = 0;
        // Whether `collectibles_update` can contain more than one entry per collectible.
        let mut need_optimize = false;
        let mut collectibles_update = if is_aggregating_node(aggregation) {
            dirty_count = task
                .get_aggregated_dirty_container_count()
                .copied()
                .unwrap_or_default();
            current_session_clean_count = task
                .get_aggregated_current_session_clean_container_count()
                .copied()
                .unwrap_or_default();
            // Allocate an upper bound of the number of entries up front, so the update isn't
            // reallocated while the task is locked.
            let mut collectibles_update = CollectiblesUpdateVec::with_capacity(
                task.collectibles_len() + task.aggregated_collectibles_len(),
            );
            collectibles_update.extend(task.iter_collectibles().map(|(&k, &v)| (k, v)));
            for (collectible, count) in task.iter_aggregated_collectibles() {
                if *count > 0 {
                    collectibles_update.push((*collectible, 1));
                }
            }
            // A collectible can be listed twice: own and aggregated.
            need_optimize =
                !task.is_collectibles_empty() && !task.is_aggregated_collectibles_empty();
            collectibles_update
        } else {
            task.iter_collectibles().map(|(&k, &v)| (k, v)).collect()
        };
        // The uppers haven't seen the pending changes yet (see `stage_outgoing_collectibles`), so
        // subtract them.
        if !task.is_pending_collectibles_empty() {
            collectibles_update.extend(task.iter_pending_collectibles().map(|(&k, &v)| (k, -v)));
            need_optimize = true;
        }
        let (dirty, current_session_clean) = task.dirty_state();
        if dirty {
            dirty_count += 1;
        }
        if current_session_clean {
            current_session_clean_count += 1;
        }

        let mut result = Self::new().collectibles_update(collectibles_update);
        // Duplicate entries must net out before the update is applied: otherwise a collectible
        // could disappear and appear again in the upper, which invalidates its readers. Not all
        // callers optimize the update (`balance_edge` applies it while holding both locks).
        if need_optimize {
            result = result.optimize();
        }
        if dirty_count > 0 {
            result = result.dirty_container_update(
                task.id(),
                if dirty_count > 0 { 1 } else { 0 },
                if dirty_count > 0 && dirty_count - current_session_clean_count <= 0 {
                    1
                } else {
                    0
                },
            );
        }
        result
    }

    /// Combines the collectibles entries of the update into one net count per collectible and
    /// drops the collectibles whose contributions cancel out.
    ///
    /// For an aggregating task, [`AggregatedDataUpdate::from_task`] emits both the task's own
    /// collectible counts and `+1` for each positive aggregated collectible. A task that drops or
    /// takes the collectibles of its children holds an own count of `-1` for each collectible of
    /// its subgraph, so most of those entries cancel out. Optimizing avoids inserting and removing
    /// them again in every upper.
    ///
    /// Applying the optimized update (or its inversion) to an upper yields the same counts and the
    /// same set of collectibles whose presence changes, as applying the original one. Only
    /// intermediate presence flips within the update are skipped.
    ///
    /// This is O(number of entries), so call it after releasing the task lock, where different
    /// workers can optimize their updates concurrently.
    fn optimize(mut self) -> Self {
        self.collectibles_update = sum_collectibles_update(take(&mut self.collectibles_update));
        self
    }

    /// Merges `other` into this update, so that applying the result has the same net effect as
    /// applying both updates one after the other. Intermediate presence flips that cancel out
    /// are skipped, as with [`AggregatedDataUpdate::optimize`].
    ///
    /// Both dirty container updates (if any) must be for the same dirty container. This holds for
    /// the updates returned by [`AggregatedDataUpdate::apply`] on the same task, which always
    /// use that task's id.
    ///
    /// Collectible entries are only concatenated. Since their order doesn't matter, the smaller
    /// list is appended to the larger one. Call [`AggregatedDataUpdate::optimize`] afterwards to
    /// combine them, ideally after releasing any task lock. To merge many updates, prefer
    /// [`AggregatedDataUpdate::merge_all`].
    fn merge(&mut self, other: Self) {
        let Self {
            dirty_container_update,
            mut collectibles_update,
        } = other;
        if let Some(other) = dirty_container_update {
            match &mut self.dirty_container_update {
                Some(update) => {
                    debug_assert_eq!(
                        update.task_id, other.task_id,
                        "can only merge dirty container updates for the same dirty container"
                    );
                    update.dirty_count += other.dirty_count;
                    update.current_session_clean_count += other.current_session_clean_count;
                    if update.dirty_count == 0 && update.current_session_clean_count == 0 {
                        self.dirty_container_update = None;
                    }
                }
                None => self.dirty_container_update = Some(other),
            }
        }
        if collectibles_update.len() > self.collectibles_update.len() {
            swap(&mut self.collectibles_update, &mut collectibles_update);
        }
        self.collectibles_update.extend(collectibles_update);
    }

    /// Merges all `updates` into a single optimized update, with the same requirements as
    /// [`AggregatedDataUpdate::merge`].
    ///
    /// The update with the most collectible entries is used as the base, so its entries are not
    /// moved, and the capacity for all other entries is reserved once, so concatenating doesn't
    /// reallocate repeatedly. A single update is returned as is, without optimizing it.
    ///
    /// This is O(number of entries), so call it after releasing any task lock.
    fn merge_all(mut updates: Vec<Self>) -> Self {
        if updates.len() <= 1 {
            return updates.pop().unwrap_or_default();
        }
        let largest = updates
            .iter()
            .enumerate()
            .max_by_key(|(_, update)| update.collectibles_update.len())
            .map(|(index, _)| index)
            .unwrap_or_default();
        let mut result = updates.swap_remove(largest);
        result.collectibles_update.reserve(
            updates
                .iter()
                .map(|update| update.collectibles_update.len())
                .sum(),
        );
        for update in updates {
            result.merge(update);
        }
        result.optimize()
    }

    /// Inverts the update. This is used when the task is removed from an upper task.
    fn invert(mut self) -> Self {
        let Self {
            dirty_container_update,
            collectibles_update,
        } = &mut self;
        if let Some(update) = dirty_container_update.as_mut() {
            update.dirty_count = -update.dirty_count;
            update.current_session_clean_count = -update.current_session_clean_count;
        }
        for (_, value) in collectibles_update.iter_mut() {
            *value = -*value;
        }
        self
    }

    /// Applies the update to the task. It may return an aggregated update that should be applied to
    /// upper tasks.
    #[allow(clippy::needless_late_init)]
    fn apply(
        &self,
        task: &mut TaskGuard<'_>,
        should_track_activeness: bool,
        queue: &mut AggregationUpdateQueue,
    ) -> AggregatedDataUpdate {
        fn before_after_to_diff_value(before: bool, after: bool) -> i32 {
            match (before, after) {
                (true, false) => -1,
                (false, true) => 1,
                _ => 0,
            }
        }

        let Self {
            dirty_container_update,
            collectibles_update,
        } = self;
        let mut result = Self::default();
        if let &Some(DirtyContainerUpdate {
            task_id: dirty_container_id,
            dirty_count: count,
            current_session_clean_count: current_session_clean_update,
        }) = dirty_container_update
        {
            if should_track_activeness {
                // When a dirty container count is increased and the task is considered as active
                // we need to schedule the dirty tasks in the new dirty container
                let current_session_update = count - current_session_clean_update;
                if current_session_update > 0 && task.is_active() {
                    queue.push_find_and_schedule_dirty(dirty_container_id)
                }
            }

            // Update AggregatedDirtyContainer and compute aggregated update
            let mut dirty_container_count_update = 0;
            let old_dirty_single_container_count;
            let new_dirty_single_container_count;
            if count != 0 {
                new_dirty_single_container_count =
                    task.update_and_get_aggregated_dirty_containers(dirty_container_id, count);
                old_dirty_single_container_count = new_dirty_single_container_count - count;
                dirty_container_count_update = before_after_to_diff_value(
                    old_dirty_single_container_count > 0,
                    new_dirty_single_container_count > 0,
                );
            } else {
                new_dirty_single_container_count = task
                    .get_aggregated_dirty_containers(&dirty_container_id)
                    .copied()
                    .unwrap_or_default();
                old_dirty_single_container_count = new_dirty_single_container_count;
            }

            // Update AggregatedSessionDependentCleanContainer
            let old_single_container_current_session_clean_count;
            let new_single_container_current_session_clean_count;
            if current_session_clean_update != 0 {
                new_single_container_current_session_clean_count = task
                    .update_and_get_aggregated_current_session_clean_containers(
                        dirty_container_id,
                        current_session_clean_update,
                    );
                old_single_container_current_session_clean_count =
                    new_single_container_current_session_clean_count - current_session_clean_update;
            } else {
                new_single_container_current_session_clean_count = task
                    .get_aggregated_current_session_clean_containers(&dirty_container_id)
                    .copied()
                    .unwrap_or_default();
                old_single_container_current_session_clean_count =
                    new_single_container_current_session_clean_count;
            }

            // compute aggregated update
            let was_single_container_clean = old_dirty_single_container_count > 0
                && old_dirty_single_container_count
                    <= old_single_container_current_session_clean_count;
            let is_single_container_clean = new_dirty_single_container_count > 0
                && new_dirty_single_container_count
                    <= new_single_container_current_session_clean_count;
            let current_session_clean_update =
                before_after_to_diff_value(was_single_container_clean, is_single_container_clean);

            if dirty_container_count_update != 0 || current_session_clean_update != 0 {
                let (is_self_dirty, current_session_self_clean) = task.dirty_state();

                let task_id = task.id();

                // Update AggregatedDirtyContainerCount and compute aggregate value
                let old_dirty_container_count;
                let new_dirty_container_count;
                if dirty_container_count_update != 0 {
                    new_dirty_container_count = task
                        .update_and_get_aggregated_dirty_container_count(
                            dirty_container_count_update,
                        );
                    old_dirty_container_count =
                        new_dirty_container_count - dirty_container_count_update;
                } else {
                    new_dirty_container_count = task
                        .get_aggregated_dirty_container_count()
                        .copied()
                        .unwrap_or_default();
                    old_dirty_container_count = new_dirty_container_count;
                };

                // Update AggregatedSessionDependentCleanContainerCount and compute aggregate value
                let new_current_session_clean_container_count;
                let old_current_session_clean_container_count;
                if current_session_clean_update != 0 {
                    new_current_session_clean_container_count = task
                        .update_and_get_aggregated_current_session_clean_container_count(
                            current_session_clean_update,
                        );
                    old_current_session_clean_container_count =
                        new_current_session_clean_container_count - current_session_clean_update;
                } else {
                    new_current_session_clean_container_count = task
                        .get_aggregated_current_session_clean_container_count()
                        .copied()
                        .unwrap_or_default();
                    old_current_session_clean_container_count =
                        new_current_session_clean_container_count;
                };

                let compute_result = ComputeDirtyAndCleanUpdate {
                    old_dirty_container_count,
                    new_dirty_container_count,
                    old_current_session_clean_container_count,
                    new_current_session_clean_container_count,
                    old_self_dirty: is_self_dirty,
                    new_self_dirty: is_self_dirty,
                    old_current_session_self_clean: current_session_self_clean,
                    new_current_session_self_clean: current_session_self_clean,
                }
                .compute();

                if let Some(aggregated_update) = compute_result.aggregated_update(task_id) {
                    result = aggregated_update;

                    if let Some(update) = result.dirty_container_update
                        && update.dirty_count - update.current_session_clean_count < 0
                    {
                        // When the current task is no longer dirty, we need to fire the
                        // aggregate root events and do some cleanup
                        if let Some(activeness_state) = task.get_activeness_state_mut() {
                            activeness_state.all_clean_event.notify(usize::MAX);
                            activeness_state.unset_active_until_clean();
                            if activeness_state.is_empty() {
                                task.take_activeness_state();
                            }
                        }
                    }
                }
            }
        }
        for (collectible, count) in collectibles_update {
            let mut added = false;
            let mut removed = false;
            task.update_aggregated_collectibles(*collectible, |old: Option<i32>| {
                let old = old.unwrap_or(0);
                let new = old + *count;
                if old <= 0 && new > 0 {
                    added = true;
                } else if old > 0 && new <= 0 {
                    removed = true;
                }
                (new != 0).then_some(new)
            });
            if added || removed {
                let ty = collectible.collectible_type;
                let dependent: TaskIdVec = task
                    .iter_collectibles_dependents()
                    .filter_map(|(collectible_type, task)| (collectible_type == ty).then_some(task))
                    .collect();
                if !dependent.is_empty() {
                    queue.push(AggregationUpdateJob::InvalidateDueToCollectiblesChange {
                        task_ids: dependent,
                        collectibles_task: task.id(),
                        collectible_type: ty,
                    })
                }
            }
            if added {
                result.collectibles_update.push((*collectible, 1));
            } else if removed {
                result.collectibles_update.push((*collectible, -1));
            }
        }
        stage_outgoing_collectibles(task, &mut result);
        result
    }

    /// Returns true, when the update is empty resp. a no-op.
    fn is_empty(&self) -> bool {
        let Self {
            dirty_container_update,
            collectibles_update,
        } = self;
        dirty_container_update.is_none() && collectibles_update.is_empty()
    }

    /// Creates a new empty update.
    pub fn new() -> Self {
        Self {
            dirty_container_update: None,
            collectibles_update: SmallVec::new(),
        }
    }

    /// Adds a dirty container update to the update.
    pub fn dirty_container_update(
        mut self,
        task_id: TaskId,
        count: i32,
        current_session_clean_update: i32,
    ) -> Self {
        self.dirty_container_update = Some(DirtyContainerUpdate {
            task_id,
            dirty_count: count,
            current_session_clean_count: current_session_clean_update,
        });
        self
    }

    /// Adds a collectibles update to the update.
    pub fn collectibles_update(mut self, collectibles_update: CollectiblesUpdateVec) -> Self {
        self.collectibles_update = collectibles_update;
        self
    }
}

/// An aggregation number update job that is enqueued.
struct AggregationNumberUpdate {
    base_aggregation_number: u32,
    distance: Option<NonZeroU32>,
    #[cfg(feature = "trace_aggregation_update_queue")]
    span: Option<Span>,
}

/// Counts an addition of `follower_ids` to the uppers of the locked `owner` as pending (see
/// "Pending additions" in the module docs). The owner publishes the addition under its lock, but
/// it's applied after the lock is released. The queue that applies it must settle it, see
/// [`AggregationUpdateQueue::add_pending_addition`].
pub(super) fn publish_pending_addition(owner: &mut TaskGuard<'_>, follower_ids: &[TaskId]) {
    if !owner.has_pending_follower_additions() {
        owner.set_pending_follower_additions(Box::default());
    }
    owner
        .get_pending_follower_additions_mut()
        .expect("pending follower additions were just set")
        .add(follower_ids);
}

/// The followers whose removal is parked, see [`park_lost_followers`].
type ParkedFollowers = SmallVec<[TaskId; 1]>;

/// From this number of parked followers, they are put in a set to filter the lost followers.
const FILTER_PARKED_FOLLOWERS_WITH_SET: usize = 16;

/// Parks the removal of the edges between each of `upper_ids` and each of `follower_ids` that the
/// locked `owner` has a pending addition of. The owner snapshotted its followers after publishing
/// the addition, but the uppers might not have got it yet. Removing these edges now could remove
/// another path's edge (e.g. one of another inner task that has the same follower).
///
/// Returns the followers whose removal was parked, which the caller must not remove. They are
/// removed once the owner has no pending addition of them anymore (see
/// [`AggregationUpdateQueue::settle_pending_additions`]).
fn park_lost_followers(
    owner: &mut TaskGuard<'_>,
    upper_ids: impl FnOnce() -> TaskIdVec,
    follower_ids: &[TaskId],
) -> ParkedFollowers {
    match owner.get_pending_follower_additions_mut() {
        Some(pending) if !follower_ids.is_empty() => {
            pending.park_removals(&upper_ids(), follower_ids)
        }
        _ => ParkedFollowers::new(),
    }
}

/// Removes the `parked` followers from `followers`.
fn without_parked(followers: TaskIdVec, parked: &ParkedFollowers) -> TaskIdVec {
    if parked.is_empty() {
        followers
    } else if parked.len() < FILTER_PARKED_FOLLOWERS_WITH_SET {
        followers
            .into_iter()
            .filter(|follower_id| !parked.contains(follower_id))
            .collect()
    } else {
        let parked: FxHashSet<_> = parked.iter().copied().collect();
        followers
            .into_iter()
            .filter(|follower_id| !parked.contains(follower_id))
            .collect()
    }
}

/// An aggregated data update job that is enqueued. See `AggregatedDataUpdate`.
struct AggregationUpdateJobItem {
    job: AggregationUpdateJob,
    #[cfg(feature = "trace_aggregation_update_queue")]
    span: Option<Span>,
}

impl AggregationUpdateJobItem {
    fn new(job: AggregationUpdateJob) -> Self {
        Self {
            job,
            #[cfg(feature = "trace_aggregation_update_queue")]
            span: Some(Span::current()),
        }
    }

    fn entered(self) -> AggregationUpdateJobGuard {
        AggregationUpdateJobGuard {
            job: self.job,
            #[cfg(feature = "trace_aggregation_update_queue")]
            _guard: self.span.map(|s| s.entered()),
        }
    }
}

struct AggregationUpdateJobGuard {
    job: AggregationUpdateJob,
    #[cfg(feature = "trace_aggregation_update_queue")]
    _guard: Option<tracing::span::EnteredSpan>,
}

/// A balancing job that is enqueued. See `balance_edge`.
struct BalanceJob {
    upper_id: TaskId,
    task_id: TaskId,
    #[cfg(feature = "trace_aggregation_update_queue")]
    span: Option<Span>,
}

impl BalanceJob {
    fn new(upper: TaskId, task: TaskId) -> Self {
        Self {
            upper_id: upper,
            task_id: task,
            #[cfg(feature = "trace_aggregation_update_queue")]
            span: Some(Span::current()),
        }
    }
}

impl Hash for BalanceJob {
    fn hash<H: std::hash::Hasher>(&self, state: &mut H) {
        self.upper_id.hash(state);
        self.task_id.hash(state);
    }
}

impl PartialEq for BalanceJob {
    fn eq(&self, other: &Self) -> bool {
        self.upper_id == other.upper_id && self.task_id == other.task_id
    }
}

impl Eq for BalanceJob {}

/// An optimization job that is enqueued. See `optimize_task`.
struct OptimizeJob {
    task_id: TaskId,
    /// Whether the `optimization_pending` flag was known to already be set on the task at
    /// the moment the job was enqueued. When this is true, dropping the job (because the
    /// per-queue optimization budget got exhausted before processing it, or because the
    /// in-memory queue was full at push time) does not require taking a task lock to mark
    /// the task pending — the flag is already set.
    ///
    /// This is a best-effort snapshot taken at push time. It can become stale by the time
    /// the job is processed, either through:
    /// - concurrent updates (another thread sets or clears `optimization_pending`), or
    /// - `RingSet` deduplication (a second push for the same `task_id` is a no-op even if it would
    ///   record a different snapshot — the original entry's value is kept).
    ///
    /// A stale snapshot is still correct, just possibly suboptimal:
    /// - If the snapshot is `false` but the flag is now `true`: at drop we acquire a guard and
    ///   re-set the flag (a no-op write — slightly wasted work, but correct).
    /// - If the snapshot is `true` but the flag is now `false`: at drop we skip the guard. The
    ///   only way this can happen is that some other path ran `optimize_task` for this task and
    ///   cleared the flag — i.e., the optimization we were about to drop has already been
    ///   performed. Skipping the flag set is exactly what we want.
    optimization_pending_flag_already_set: bool,
    #[cfg(feature = "trace_aggregation_update_queue")]
    span: Option<Span>,
}

impl OptimizeJob {
    fn new(task: TaskId, optimization_pending_flag_already_set: bool) -> Self {
        Self {
            task_id: task,
            optimization_pending_flag_already_set,
            #[cfg(feature = "trace_aggregation_update_queue")]
            span: Some(Span::current()),
        }
    }
}

impl Hash for OptimizeJob {
    fn hash<H: std::hash::Hasher>(&self, state: &mut H) {
        self.task_id.hash(state);
    }
}

impl PartialEq for OptimizeJob {
    fn eq(&self, other: &Self) -> bool {
        self.task_id == other.task_id
    }
}

impl Eq for OptimizeJob {}

/// A job to find and schedule dirty tasks that is enqueued. See `find_and_schedule_dirty`.
struct FindAndScheduleJob {
    task_id: TaskId,
    #[cfg(feature = "trace_find_and_schedule")]
    span: Option<Span>,
}

impl FindAndScheduleJob {
    fn new(task: TaskId) -> Self {
        Self {
            task_id: task,
            #[cfg(feature = "trace_find_and_schedule")]
            span: Some(Span::current()),
        }
    }
}

impl Hash for FindAndScheduleJob {
    fn hash<H: std::hash::Hasher>(&self, state: &mut H) {
        self.task_id.hash(state);
    }
}

impl PartialEq for FindAndScheduleJob {
    fn eq(&self, other: &Self) -> bool {
        self.task_id == other.task_id
    }
}

impl Eq for FindAndScheduleJob {}

#[cfg(feature = "trace_aggregation_update_stats")]
#[derive(Default, Debug)]
pub struct AggregationUpdateQueueStats {
    new_followers: usize,
    inner_of_upper_has_new_follower: usize,
    inner_of_uppers_has_new_follower: usize,
    inner_of_upper_has_new_followers: usize,
    lost_followers: usize,
    inner_of_upper_lost_follower: usize,
    inner_of_upper_lost_followers: usize,
    inner_of_uppers_lost_follower: usize,
    balance_edge: usize,
    balance_edge_batches: usize,
    update_aggregation_number: usize,
    update_aggregation_number_batches: usize,
    optimize_task: usize,
    aggregated_data_update: usize,
    invalidate_due_to_collectibles_change: usize,
    find_and_schedule_dirty_batches: usize,
    find_and_schedule_dirty: usize,
    schedule_task: usize,
}

#[cfg(test)]
type TestHook = Box<dyn FnOnce(&mut ExecuteContext<'_>) + Send>;

/// A queue for aggregation update jobs.
///
/// Jobs are processed by priority: `jobs`, aggregation number updates, balancing, edge removals,
/// optimizations, finding dirty tasks and scheduling them. Work that a job generates is again
/// processed by this priority, so e.g. the data update of a removal runs before the next removal.
/// Tasks that jobs invalidate (collectibles dependents) are only handed to the scheduler after the
/// queue is drained, see `invalidated_tasks`.
///
/// Edge removals (`InnerOf{Upper,Uppers}LostFollower(s)`) wait in `removal_jobs` until all
/// additions and balancing in the queue are done. When the same edge, or a task reachable through
/// another edge, is removed and added in the same queue, its aggregated data then goes `1 -> 2 ->
/// 1` instead of `1 -> 0 -> 1`. This avoids removing and re-adding the data, the invalidations of
/// collectibles dependents that this causes, and readers temporarily missing collectibles. It
/// doesn't help when the removal and the addition are in different queues.
///
/// Processing a removal after the addition of the same edge is the ordinary case. A removal that
/// is still processed before its addition (from another queue) records follower debt (see module
/// docs), so the deferral doesn't change correctness.
#[derive(Default)]
pub struct AggregationUpdateQueue {
    jobs: VecDeque<AggregationUpdateJobItem>,
    /// Edge removal jobs, processed after `jobs`, aggregation number updates and balancing.
    removal_jobs: VecDeque<AggregationUpdateJobItem>,
    aggregation_number_updates: FxIndexMap<TaskId, AggregationNumberUpdate>,
    done_aggregation_number_updates: FxHashMap<TaskId, AggregationNumberUpdate>,
    find_and_schedule: FxRingSet<FindAndScheduleJob>,
    balance_queue: FxRingSet<BalanceJob>,
    optimize_queue: FxRingSet<OptimizeJob>,
    /// Number of optimizations executed by this queue so far. See
    /// `MAX_OPTIMIZATIONS_PER_QUEUE`.
    optimizations_executed: usize,
    scheduled_tasks: FxHashMap<TaskId, TaskPriority>,
    /// Tasks this queue invalidated (e.g. collectibles dependents), with their scheduling
    /// priorities. They are already marked as scheduled, but are only handed to the scheduler
    /// after the queue is drained, so the queue does not schedule them before it propagates their
    /// dirty state to the aggregating uppers. [`Self::execute`] schedules them, while
    /// [`Self::execute_without_scheduling`] returns them to the caller. Activation scheduling
    /// (`find_and_schedule`) is unchanged.
    invalidated_tasks: TasksToSchedule,
    /// The pending additions that jobs of this queue apply, per owner and follower (see "Pending
    /// additions" in the module docs). Settled once the queue has no other work left, so after
    /// the additions were fully applied.
    pending_additions: FxHashMap<TaskId, CounterMap<TaskId, u32, 1>>,
    /// One-shot interleaving at the unlocked boundary after the debt precheck and before the inner
    /// write. Per-queue (not global), and absent from production builds.
    #[cfg(test)]
    before_inner_write: Option<TestHook>,
    /// One-shot interleaving at the unlocked boundary after a removal recorded debt and before it
    /// rechecks the inner edge. Per-queue (not global), and absent from production builds.
    #[cfg(test)]
    before_debt_recheck: Option<TestHook>,
    #[cfg(feature = "trace_aggregation_update_stats")]
    pub stats: AggregationUpdateQueueStats,
}

impl AggregationUpdateQueue {
    /// Creates a new empty queue.
    pub fn new() -> Self {
        Self {
            jobs: VecDeque::with_capacity(0),
            removal_jobs: VecDeque::with_capacity(0),
            aggregation_number_updates: FxIndexMap::default(),
            done_aggregation_number_updates: FxHashMap::default(),
            find_and_schedule: FxRingSet::default(),
            balance_queue: FxRingSet::default(),
            optimize_queue: FxRingSet::default(),
            optimizations_executed: 0,
            scheduled_tasks: FxHashMap::default(),
            invalidated_tasks: TasksToSchedule::new(),
            pending_additions: FxHashMap::default(),
            #[cfg(test)]
            before_inner_write: None,
            #[cfg(test)]
            before_debt_recheck: None,
            #[cfg(feature = "trace_aggregation_update_stats")]
            stats: AggregationUpdateQueueStats::default(),
        }
    }

    /// Runs the test's simulated concurrent operation without holding either task lock.
    #[cfg(test)]
    fn before_inner_write_for_testing(&mut self, ctx: &mut ExecuteContext<'_>) {
        if let Some(hook) = self.before_inner_write.take() {
            hook(ctx);
        }
    }

    /// Runs the test's simulated concurrent operation without holding either task lock.
    #[cfg(test)]
    fn before_debt_recheck_for_testing(&mut self, ctx: &mut ExecuteContext<'_>) {
        if let Some(hook) = self.before_debt_recheck.take() {
            hook(ctx);
        }
    }

    /// A queue that defers every optimization: each request is recorded on its task's
    /// `optimization_pending` flag instead of being enqueued.
    pub fn new_without_optimizations() -> Self {
        Self {
            // Start the budget already spent, so every optimization is refused.
            optimizations_executed: MAX_OPTIMIZATIONS_PER_QUEUE,
            ..Self::new()
        }
    }

    /// Returns true, when the queue is empty.
    pub fn is_empty(&self) -> bool {
        let Self {
            jobs,
            removal_jobs,
            aggregation_number_updates,
            find_and_schedule,
            balance_queue,
            optimize_queue,
            optimizations_executed: _,
            done_aggregation_number_updates: _,
            scheduled_tasks,
            invalidated_tasks,
            pending_additions,
            #[cfg(test)]
                before_inner_write: _,
            #[cfg(test)]
                before_debt_recheck: _,
            #[cfg(feature = "trace_aggregation_update_stats")]
                stats: _,
        } = self;
        jobs.is_empty()
            && removal_jobs.is_empty()
            && aggregation_number_updates.is_empty()
            && find_and_schedule.is_empty()
            && balance_queue.is_empty()
            && optimize_queue.is_empty()
            && scheduled_tasks.is_empty()
            && invalidated_tasks.is_empty()
            && pending_additions.is_empty()
    }

    /// Pushes a job to the queue.
    pub fn push(&mut self, job: AggregationUpdateJob) {
        match job {
            AggregationUpdateJob::UpdateAggregationNumber {
                task_id,
                base_aggregation_number,
                distance,
            } => {
                match self.aggregation_number_updates.entry(task_id) {
                    Entry::Occupied(mut entry) => {
                        let update = entry.get_mut();
                        update.base_aggregation_number =
                            max(update.base_aggregation_number, base_aggregation_number);
                        if let Some(distance) = distance {
                            if let Some(update_distance) = update.distance.as_mut() {
                                *update_distance = max(*update_distance, distance);
                            } else {
                                update.distance = Some(distance);
                            }
                        }
                    }
                    Entry::Vacant(entry) => {
                        match self.done_aggregation_number_updates.entry(task_id) {
                            HashMapEntry::Occupied(mut entry) => {
                                let update = entry.get_mut();
                                let change =
                                    if update.base_aggregation_number < base_aggregation_number {
                                        true
                                    } else if let Some(distance) = distance {
                                        update.distance.is_none_or(|d| d < distance)
                                    } else {
                                        false
                                    };
                                if !change {
                                    return;
                                }
                                entry.remove();
                            }
                            HashMapEntry::Vacant(_) => {}
                        }
                        entry.insert(AggregationNumberUpdate {
                            base_aggregation_number,
                            distance,
                            #[cfg(feature = "trace_aggregation_update_queue")]
                            span: Some(Span::current()),
                        });
                    }
                };
            }
            AggregationUpdateJob::BalanceEdge { upper_id, task_id } => {
                self.balance_queue
                    .push_back(BalanceJob::new(upper_id, task_id));
            }
            _ if job.is_edge_removal() => {
                self.removal_jobs
                    .push_back(AggregationUpdateJobItem::new(job));
            }
            _ => {
                self.jobs.push_back(AggregationUpdateJobItem::new(job));
            }
        }
    }

    /// Extends the queue with multiple jobs.
    pub fn extend(&mut self, jobs: impl IntoIterator<Item = AggregationUpdateJob>) {
        for job in jobs {
            self.push(job);
        }
    }

    /// Lets this queue settle a pending addition of `follower_ids` by `owner`, which a job of this
    /// queue applies (see [`publish_pending_addition`]). It's settled once the queue has no other
    /// work left.
    pub(super) fn add_pending_addition(&mut self, owner: TaskId, follower_ids: &[TaskId]) {
        let followers = self.pending_additions.entry(owner).or_default();
        for &follower_id in follower_ids {
            followers.update_count(follower_id, 1);
        }
    }

    /// Counts an addition of `follower_ids` to the uppers of the locked `owner` as pending, which a
    /// job pushed to this queue applies. See [`publish_pending_addition`] and
    /// [`Self::add_pending_addition`].
    fn register_pending_addition(&mut self, owner: &mut TaskGuard<'_>, follower_ids: &[TaskId]) {
        publish_pending_addition(owner, follower_ids);
        self.add_pending_addition(owner.id(), follower_ids);
    }

    /// Settles the pending additions of this queue once it has no other work left, so after the
    /// additions were fully applied. Queues the parked removals of followers that have no pending
    /// addition anymore.
    ///
    /// Locks each owner task once.
    fn settle_pending_additions(&mut self, ctx: &mut ExecuteContext<'_>) {
        for (owner, followers) in take(&mut self.pending_additions) {
            let mut task = ctx.task(
                owner,
                // For performance reasons this should stay `Meta` and not `All`
                AGGREGATION_UPDATE_CATEGORY,
            );
            let additions = task
                .get_pending_follower_additions_mut()
                .unwrap_or_else(|| panic!("{owner} has no pending follower additions to settle"));
            let released = additions.settle(followers);
            if additions.is_empty() {
                task.take_pending_follower_additions();
            }
            drop(task);
            for (upper_id, follower_id, count) in released {
                for _ in 0..count {
                    self.push(AggregationUpdateJob::InnerOfUpperLostFollowers {
                        upper_id,
                        lost_follower_ids: smallvec![follower_id],
                    });
                }
            }
        }
    }

    /// Pushes a job to find and schedule dirty tasks.
    pub fn push_find_and_schedule_dirty(&mut self, task_id: TaskId) {
        self.find_and_schedule
            .push_back(FindAndScheduleJob::new(task_id));
    }

    /// Extends the queue with multiple jobs to find and schedule dirty tasks.
    pub fn extend_find_and_schedule_dirty(&mut self, task_ids: impl IntoIterator<Item = TaskId>) {
        self.find_and_schedule
            .extend(task_ids.into_iter().map(FindAndScheduleJob::new));
    }

    /// Whether this queue has reached its lifetime budget for executed optimizations.
    /// While exhausted, popped `OptimizeJob`s are dropped instead of run, and pushes don't
    /// enqueue (see [`Self::try_enqueue_optimize_job`]).
    fn is_optimization_budget_exhausted(&self) -> bool {
        self.optimizations_executed >= MAX_OPTIMIZATIONS_PER_QUEUE
    }

    /// Tries to enqueue an `OptimizeJob`. Returns `false` if the in-memory queue is at its
    /// `MAX_OPTIMIZE_QUEUE_SIZE` cap or this queue's lifetime budget is exhausted, in which
    /// case the caller is responsible for setting `optimization_pending` on the task so the
    /// dropped optimization can be recovered later via [`Self::check_optimization_pending`].
    ///
    /// Pass `optimization_pending_flag_already_set = true` when `optimization_pending` was just
    /// observed as `true`. If this job is later dropped at process time (because the budget
    /// runs out before it gets a turn), this lets us skip a task lock that would only be used
    /// to re-write a flag that's already set.
    #[must_use = "if false, the caller must set `optimization_pending` to recover the drop"]
    fn try_enqueue_optimize_job(
        &mut self,
        task_id: TaskId,
        optimization_pending_flag_already_set: bool,
    ) -> bool {
        if self.is_optimization_budget_exhausted()
            || self.optimize_queue.len() >= MAX_OPTIMIZE_QUEUE_SIZE
        {
            return false;
        }
        self.optimize_queue.push_back(OptimizeJob::new(
            task_id,
            optimization_pending_flag_already_set,
        ));
        true
    }

    /// Schedules an optimization of `task`'s aggregation number.
    ///
    /// Records the current `optimization_pending` flag value on the enqueued job — reading
    /// it is free since the caller already holds the guard, and the saved flag value lets
    /// a later drop avoid an unnecessary flag write.
    /// If the job can't be enqueued the flag is set on the task instead.
    fn push_optimize_task(&mut self, task: &mut TaskGuard<'_>) {
        let optimization_pending_flag_already_set = task.optimization_pending();
        if !self.try_enqueue_optimize_job(task.id(), optimization_pending_flag_already_set) {
            task.set_optimization_pending(true);
        }
    }

    /// May optimize after a single edge change at a power-of-two raw entry count. Debt entries
    /// count too: this is an approximate optimization heuristic, not a count of semantic edges.
    fn maybe_optimize_task(&mut self, count: usize, task: &mut TaskGuard<'_>) {
        if count.is_power_of_two() {
            self.push_optimize_task(task);
        }
    }

    /// Batched changes compare ceiling powers instead. This intentionally differs from the single
    /// change heuristic: e.g. 3 -> 4 triggers that heuristic, but not this one. Callers retain
    /// their existing before/after count estimates, including raw debt entries.
    fn maybe_optimize_task_after_batch(
        &mut self,
        before: usize,
        after: usize,
        task: &mut TaskGuard<'_>,
    ) {
        if before.next_power_of_two() != after.next_power_of_two() {
            self.push_optimize_task(task);
        }
    }

    /// Like [`Self::push_optimize_task`], but takes a task id instead of a guard.
    ///
    /// Only called from `optimize_task`'s self re-enqueue, which has just cleared the flag at
    /// entry, so the enqueued job carries `optimization_pending_flag_already_set = false`. The
    /// `Meta`-category guard is acquired only when the push has to be dropped.
    fn push_optimize_task_by_id(&mut self, ctx: &mut ExecuteContext<'_>, task_id: TaskId) {
        if !self.try_enqueue_optimize_job(task_id, false) {
            lock_and_mark_optimization_pending(ctx, task_id);
        }
    }

    /// If the `optimization_pending` flag is set on `task`, enqueues an `OptimizeJob` so the
    /// dropped optimization gets retried. Used as a lazy recovery hook from aggregation
    /// update handlers that already hold a task guard. The flag itself is cleared later,
    /// when `optimize_task` actually runs for this task.
    ///
    /// Intentionally not called from `find_and_schedule_dirty_internal` or increase_active_count:
    /// these functions do not modify the aggregation graph or use it in a way that  benefits from
    /// up-to-date optimization, so we leave its tasks for one of the other recovery hooks to
    /// pick up.  These functions are also in the crticial path of execution, it is better to defer
    /// optimization work to where it is required.
    fn check_optimization_pending(&mut self, task: &TaskGuard<'_>) {
        if !task.optimization_pending() {
            // Common case: nothing pending, no work to do.
            return;
        }
        // Flag is already set: even if this job ends up being dropped, no flag write is
        // needed and we can let the return value go.
        let _ = self.try_enqueue_optimize_job(task.id(), true);
    }

    /// Runs the job and all dependent jobs until it's done.
    ///
    /// Removals of followers that wait for a pending addition of another operation are completed
    /// by that operation (see "Pending additions" in the module docs).
    pub fn run(job: AggregationUpdateJob, ctx: &mut ExecuteContext<'_>) {
        let mut queue = Self::new();
        queue.push(job);
        queue.execute(ctx);
    }

    /// Runs everything up to the rebalance work (`balance_edge` / `optimize`), then takes the
    /// pending balance edges out of the queue and returns them instead of running them.
    ///
    /// Edge removals normally wait for balancing. Here balancing is deferred, so removals run
    /// while balance edges are pending: each step moves the balance edges out of the queue before
    /// the next one.
    ///
    /// GC uses this to stop once edge removal is done and defer the rebalance until the parallel
    /// collect is quiescent; see [`super::cleanup_old_edges_deletions_only`], which is the only
    /// caller. The queue must be built with [`Self::new_without_optimizations`].
    pub(super) fn execute_until_rebalance(
        &mut self,
        ctx: &mut ExecuteContext<'_>,
    ) -> Vec<(TaskId, TaskId)> {
        abort_on_aggregation_panic(|| {
            let mut balance_queue = take(&mut self.balance_queue);
            // With `balance_queue` empty, `process` runs `jobs`, `aggregation_number_updates` and
            // `removal_jobs` before every other queue, so nothing below them has run yet when all
            // three are empty.
            while !(self.jobs.is_empty()
                && self.aggregation_number_updates.is_empty()
                && self.removal_jobs.is_empty())
            {
                self.process(ctx);
                balance_queue.extend(self.balance_queue.drain(..));
            }
            assert!(
                self.find_and_schedule.is_empty() && self.scheduled_tasks.is_empty(),
                "GC deletion must not schedule task executions, but {} find_and_schedule and {} \
                 scheduled_tasks jobs are pending",
                self.find_and_schedule.len(),
                self.scheduled_tasks.len(),
            );
            assert!(
                self.optimize_queue.is_empty(),
                "a queue built with `new_without_optimizations` must never hold optimize jobs"
            );
            // Removals can invalidate collectibles dependents. Their dirty state has been
            // propagated, and they are already marked as scheduled, so hand them to the scheduler
            // instead of dropping them.
            self.schedule_invalidated_tasks(ctx);
            debug_assert!(self.invalidated_tasks.is_empty());
            // Pending additions are settled by the queue that applies them. Deletions only remove
            // edges, so there is none that could outlive this phase.
            assert!(
                self.pending_additions.is_empty(),
                "GC deletion must not publish follower additions"
            );
            balance_queue
                .into_iter()
                .map(|job| (job.upper_id, job.task_id))
                .collect()
        })
    }

    /// Queues balance jobs for `edges`, skipping any whose endpoints have since been collected:
    /// the edge went with them, and balancing a deleted task is what the deferral exists to avoid.
    pub fn extend_balance_edges(
        &mut self,
        edges: impl IntoIterator<Item = (TaskId, TaskId)>,
        ctx: &mut ExecuteContext<'_>,
    ) {
        for (upper_id, task_id) in edges {
            // structure as 2 if statements to ensure the first guard is dropped before the second
            // one is fetched.
            if ctx.task(upper_id, TaskDataCategory::Meta).deleted() {
                continue;
            }
            if ctx.task(task_id, TaskDataCategory::Meta).deleted() {
                continue;
            }
            self.push(AggregationUpdateJob::BalanceEdge { upper_id, task_id });
        }
    }

    /// Takes the next job of `jobs`, or the next edge removal when nothing else of higher priority
    /// (`jobs`, aggregation number updates, balancing) is pending. See the type docs.
    fn pop_job(&mut self) -> Option<AggregationUpdateJobItem> {
        if let Some(job) = self.jobs.pop_front() {
            return Some(job);
        }
        if self.aggregation_number_updates.is_empty() && self.balance_queue.is_empty() {
            return self.removal_jobs.pop_front();
        }
        None
    }

    /// Executes a single step of the queue. Returns true, when the queue is empty.
    fn process(&mut self, ctx: &mut ExecuteContext<'_>) -> bool {
        if let Some(job) = self.pop_job() {
            let job: AggregationUpdateJobGuard = job.entered();
            match job.job {
                AggregationUpdateJob::UpdateAggregationNumber { .. }
                | AggregationUpdateJob::BalanceEdge { .. } => {
                    // These jobs are never pushed to the queue
                    unreachable!();
                }
                AggregationUpdateJob::InnerOfUppersHasNewFollowers(boxed) => {
                    let InnerOfUppersHasNewFollowersJob {
                        mut upper_ids,
                        mut new_follower_ids,
                    } = *boxed;
                    let uppers = upper_ids.len();
                    let followers = new_follower_ids.len();
                    if uppers == 1 && followers == 1 {
                        #[cfg(feature = "trace_aggregation_update_stats")]
                        {
                            self.stats.new_followers += 1;
                            self.stats.inner_of_upper_has_new_follower += 1;
                        }
                        self.inner_of_upper_has_new_follower(
                            ctx,
                            new_follower_ids[0],
                            upper_ids[0],
                            1,
                        );
                    } else if uppers > followers {
                        while let Some(new_follower_id) = new_follower_ids.pop() {
                            let upper_ids = if new_follower_ids.is_empty() {
                                take(&mut upper_ids)
                            } else {
                                upper_ids.clone()
                            };
                            #[cfg(feature = "trace_aggregation_update_stats")]
                            {
                                self.stats.new_followers += uppers;
                                self.stats.inner_of_uppers_has_new_follower += 1;
                            }
                            self.inner_of_uppers_has_new_follower(ctx, new_follower_id, upper_ids);
                        }
                    } else {
                        while let Some(upper_id) = upper_ids.pop() {
                            let new_follower_ids = if upper_ids.is_empty() {
                                take(&mut new_follower_ids)
                            } else {
                                new_follower_ids.clone()
                            };
                            #[cfg(feature = "trace_aggregation_update_stats")]
                            {
                                self.stats.new_followers += followers;
                                self.stats.inner_of_upper_has_new_followers += 1;
                            }
                            self.inner_of_upper_has_new_followers(ctx, new_follower_ids, upper_id);
                        }
                    }
                }
                AggregationUpdateJob::InnerOfUppersHasNewFollower {
                    upper_ids,
                    new_follower_id,
                } => {
                    if upper_ids.len() == 1 {
                        #[cfg(feature = "trace_aggregation_update_stats")]
                        {
                            self.stats.new_followers += upper_ids.len();
                            self.stats.inner_of_upper_has_new_follower += 1;
                        }
                        self.inner_of_upper_has_new_follower(ctx, new_follower_id, upper_ids[0], 1);
                    } else {
                        #[cfg(feature = "trace_aggregation_update_stats")]
                        {
                            self.stats.new_followers += upper_ids.len();
                            self.stats.inner_of_uppers_has_new_follower += 1;
                        }
                        self.inner_of_uppers_has_new_follower(ctx, new_follower_id, upper_ids);
                    }
                }
                AggregationUpdateJob::InnerOfUppersHasNewFollowerWithCount {
                    upper_ids,
                    new_follower_id,
                } => {
                    if upper_ids.len() == 1 {
                        let (id, count) = upper_ids[0];
                        #[cfg(feature = "trace_aggregation_update_stats")]
                        {
                            self.stats.new_followers += upper_ids.len();
                            self.stats.inner_of_upper_has_new_follower += 1;
                        }
                        self.inner_of_upper_has_new_follower(ctx, new_follower_id, id, count);
                    } else {
                        #[cfg(feature = "trace_aggregation_update_stats")]
                        {
                            self.stats.new_followers += upper_ids.len();
                            self.stats.inner_of_uppers_has_new_follower += 1;
                        }
                        self.inner_of_uppers_has_new_follower(ctx, new_follower_id, upper_ids);
                    }
                }
                AggregationUpdateJob::InnerOfUpperHasNewFollowers {
                    upper_id,
                    new_follower_ids,
                } => {
                    if new_follower_ids.len() == 1 {
                        #[cfg(feature = "trace_aggregation_update_stats")]
                        {
                            self.stats.new_followers += new_follower_ids.len();
                            self.stats.inner_of_upper_has_new_follower += 1;
                        }
                        self.inner_of_upper_has_new_follower(ctx, new_follower_ids[0], upper_id, 1);
                    } else {
                        #[cfg(feature = "trace_aggregation_update_stats")]
                        {
                            self.stats.new_followers += new_follower_ids.len();
                            self.stats.inner_of_upper_has_new_followers += 1;
                        }
                        self.inner_of_upper_has_new_followers(ctx, new_follower_ids, upper_id);
                    }
                }
                AggregationUpdateJob::InnerOfUpperHasNewFollowersWithCount {
                    upper_id,
                    new_follower_ids,
                } => {
                    if new_follower_ids.len() == 1 {
                        let (id, count) = new_follower_ids[0];
                        #[cfg(feature = "trace_aggregation_update_stats")]
                        {
                            self.stats.new_followers += new_follower_ids.len();
                            self.stats.inner_of_upper_has_new_follower += 1;
                        }
                        self.inner_of_upper_has_new_follower(ctx, id, upper_id, count);
                    } else {
                        #[cfg(feature = "trace_aggregation_update_stats")]
                        {
                            self.stats.new_followers += new_follower_ids.len();
                            self.stats.inner_of_upper_has_new_followers += 1;
                        }
                        self.inner_of_upper_has_new_followers(ctx, new_follower_ids, upper_id);
                    }
                }
                AggregationUpdateJob::InnerOfUppersLostFollowers(boxed) => {
                    let InnerOfUppersLostFollowersJob {
                        mut upper_ids,
                        mut lost_follower_ids,
                    } = *boxed;
                    let uppers = upper_ids.len();
                    let followers = lost_follower_ids.len();
                    if uppers == 1 && followers == 1 {
                        #[cfg(feature = "trace_aggregation_update_stats")]
                        {
                            self.stats.lost_followers += 1;
                            self.stats.inner_of_upper_lost_follower += 1;
                        }
                        self.inner_of_upper_lost_follower(ctx, lost_follower_ids[0], upper_ids[0]);
                    } else if uppers > followers {
                        while let Some(lost_follower_id) = lost_follower_ids.pop() {
                            let upper_ids = if lost_follower_ids.is_empty() {
                                take(&mut upper_ids)
                            } else {
                                upper_ids.clone()
                            };
                            #[cfg(feature = "trace_aggregation_update_stats")]
                            {
                                self.stats.lost_followers += uppers;
                                self.stats.inner_of_upper_lost_follower += 1;
                            }
                            self.inner_of_uppers_lost_follower(ctx, lost_follower_id, upper_ids);
                        }
                    } else {
                        while let Some(upper_id) = upper_ids.pop() {
                            let lost_follower_ids = if upper_ids.is_empty() {
                                take(&mut lost_follower_ids)
                            } else {
                                lost_follower_ids.clone()
                            };
                            #[cfg(feature = "trace_aggregation_update_stats")]
                            {
                                self.stats.lost_followers += followers;
                                self.stats.inner_of_upper_lost_followers += 1;
                            }
                            self.inner_of_upper_lost_followers(ctx, lost_follower_ids, upper_id);
                        }
                    }
                }
                AggregationUpdateJob::InnerOfUppersLostFollower {
                    upper_ids,
                    lost_follower_id,
                } => {
                    if upper_ids.len() == 1 {
                        #[cfg(feature = "trace_aggregation_update_stats")]
                        {
                            self.stats.lost_followers += upper_ids.len();
                            self.stats.inner_of_upper_lost_follower += 1;
                        }
                        self.inner_of_upper_lost_follower(ctx, lost_follower_id, upper_ids[0]);
                    } else {
                        #[cfg(feature = "trace_aggregation_update_stats")]
                        {
                            self.stats.lost_followers += upper_ids.len();
                            self.stats.inner_of_uppers_lost_follower += 1;
                        }
                        self.inner_of_uppers_lost_follower(ctx, lost_follower_id, upper_ids);
                    }
                }
                AggregationUpdateJob::InnerOfUpperLostFollowers {
                    upper_id,
                    lost_follower_ids,
                } => {
                    if lost_follower_ids.len() == 1 {
                        #[cfg(feature = "trace_aggregation_update_stats")]
                        {
                            self.stats.lost_followers += lost_follower_ids.len();
                            self.stats.inner_of_upper_lost_follower += 1;
                        }
                        self.inner_of_upper_lost_follower(ctx, lost_follower_ids[0], upper_id);
                    } else {
                        #[cfg(feature = "trace_aggregation_update_stats")]
                        {
                            self.stats.lost_followers += lost_follower_ids.len();
                            self.stats.inner_of_upper_lost_followers += 1;
                        }
                        self.inner_of_upper_lost_followers(ctx, lost_follower_ids, upper_id);
                    }
                }
                AggregationUpdateJob::AggregatedDataUpdate(AggregatedDataUpdateJob {
                    upper_ids,
                    update,
                }) => {
                    #[cfg(feature = "trace_aggregation_update_stats")]
                    {
                        self.stats.aggregated_data_update += 1;
                    }
                    self.aggregated_data_update(upper_ids, ctx, update);
                }
                AggregationUpdateJob::InvalidateDueToCollectiblesChange {
                    task_ids,
                    collectibles_task,
                    collectible_type,
                } => {
                    #[cfg(feature = "trace_aggregation_update_stats")]
                    {
                        self.stats.invalidate_due_to_collectibles_change += 1;
                    }
                    let target = CollectiblesRef {
                        task: collectibles_task,
                        collectible_type,
                    };
                    for task_id in task_ids {
                        let mut task = ctx.task(task_id, TaskDataCategory::All);
                        // Like cell dependencies: if the dependency is outdated, the current
                        // execution hasn't read these collectibles yet and will see the new ones
                        // when it does, so it must be made dirty but not stale.
                        let make_stale = !task.outdated_collectibles_dependencies_contains(&target);
                        // The queue hands the task to the scheduler only after it is drained,
                        // when its dirty state has reached the aggregating uppers.
                        if let Some(parent_priority) = make_task_dirty_without_scheduling(
                            &mut task,
                            make_stale,
                            #[cfg(feature = "task_dirty_cause")]
                            TaskDirtyCause::CollectiblesChange { collectible_type },
                            self,
                            ctx,
                        ) {
                            self.invalidated_tasks.push((
                                task_id,
                                ctx.schedule_task_priority(&task, parent_priority),
                            ));
                        }
                    }
                }
                AggregationUpdateJob::AdjustParentCount { task_ids, delta } => {
                    ctx.for_each_task_meta(task_ids, "AdjustParentCount", |mut task, ctx| {
                        if task.update_and_get_parent_count(delta) == 0 {
                            ctx.note_maybe_collectible(&task);
                        }
                    });
                }
                AggregationUpdateJob::AdjustTransientRefCount { task_ids, delta } => {
                    ctx.for_each_task_meta(task_ids, "AdjustTransientRefCount", |mut task, ctx| {
                        if task.update_and_get_transient_ref_count(delta) == 0 {
                            ctx.note_maybe_collectible(&task);
                        }
                    });
                }
                AggregationUpdateJob::DecreaseActiveCount { task } => {
                    self.decrease_active_count(ctx, task);
                }
                AggregationUpdateJob::DecreaseActiveCounts { task_ids } => {
                    for task_id in task_ids {
                        self.decrease_active_count(ctx, task_id);
                    }
                }
                AggregationUpdateJob::IncreaseActiveCount {
                    task,
                    release_construction_ref,
                } => {
                    self.increase_active_count(ctx, task, release_construction_ref);
                }
                AggregationUpdateJob::IncreaseActiveCounts { task_ids } => {
                    for task_id in task_ids {
                        self.increase_active_count(
                            ctx, task_id, /* release_construction_ref */ false,
                        );
                    }
                }
            }
            false
        } else if !self.aggregation_number_updates.is_empty() {
            #[cfg(feature = "trace_aggregation_update_stats")]
            {
                self.stats.update_aggregation_number_batches += 1;
            }
            let mut remaining = MAX_COUNT_BEFORE_YIELD;
            while remaining > 0 {
                if let Some((
                    task_id,
                    AggregationNumberUpdate {
                        base_aggregation_number,
                        distance,
                        #[cfg(feature = "trace_aggregation_update_queue")]
                        span,
                    },
                )) = self.aggregation_number_updates.pop()
                {
                    #[cfg(feature = "trace_aggregation_update_queue")]
                    let _guard = span.map(|s| s.entered());
                    self.done_aggregation_number_updates.insert(
                        task_id,
                        AggregationNumberUpdate {
                            base_aggregation_number,
                            distance,
                            #[cfg(feature = "trace_aggregation_update_queue")]
                            span: None,
                        },
                    );
                    #[cfg(feature = "trace_aggregation_update_stats")]
                    {
                        self.stats.update_aggregation_number += 1;
                    }
                    self.update_aggregation_number(ctx, task_id, distance, base_aggregation_number);
                    remaining -= 1;
                } else {
                    break;
                }
            }
            false
        } else if !self.balance_queue.is_empty() {
            #[cfg(feature = "trace_aggregation_update_stats")]
            {
                self.stats.balance_edge_batches += 1;
            }
            let mut remaining = MAX_COUNT_BEFORE_YIELD;
            while remaining > 0 {
                if let Some(BalanceJob {
                    upper_id: upper,
                    task_id: task,
                    #[cfg(feature = "trace_aggregation_update_queue")]
                    span,
                }) = self.balance_queue.pop_front()
                {
                    #[cfg(feature = "trace_aggregation_update_queue")]
                    let _guard = span.map(|s| s.entered());
                    #[cfg(feature = "trace_aggregation_update_stats")]
                    {
                        self.stats.balance_edge += 1;
                    }
                    self.balance_edge(ctx, upper, task);
                    remaining -= 1;
                } else {
                    break;
                }
            }
            false
        } else if self.is_optimization_budget_exhausted() && !self.optimize_queue.is_empty() {
            // Budget exhausted: drop all remaining jobs and mark their tasks so the optimizations
            // are recovered later by a future aggregation update operation.
            ctx.for_each_task_meta(
                self.optimize_queue
                    .drain(..)
                    .filter(|job| !job.optimization_pending_flag_already_set)
                    .map(|job| job.task_id),
                "mark optimization pending",
                |mut task, _| {
                    task.set_optimization_pending(true);
                },
            );
            false
        } else if let Some(OptimizeJob {
            task_id,
            optimization_pending_flag_already_set: _,
            #[cfg(feature = "trace_aggregation_update_queue")]
            span,
        }) = self.optimize_queue.pop_front()
        {
            // Note: We must process one optimization completely before starting with the next
            // one. Otherwise this could lead to optimizing every node of a subgraph of inner
            // nodes, as all have the same upper count. Optimizing the root first lets the
            // children become "doesn't need optimization".
            #[cfg(feature = "trace_aggregation_update_queue")]
            let _guard = span.map(|s| s.entered());
            #[cfg(feature = "trace_aggregation_update_stats")]
            {
                self.stats.optimize_task += 1;
            }
            self.optimizations_executed += 1;
            self.optimize_task(ctx, task_id);
            false
        } else if !self.find_and_schedule.is_empty() {
            let count = self
                .find_and_schedule
                .len()
                .min(FIND_AND_SCHEDULE_BATCH_SIZE);
            let jobs: SmallVec<[FindAndScheduleJob; 4]> =
                self.find_and_schedule.drain(..count).collect();
            #[cfg(feature = "trace_aggregation_update_stats")]
            {
                self.stats.find_and_schedule_dirty_batches += 1;
                self.stats.find_and_schedule_dirty += jobs.len();
            }
            self.find_and_schedule_dirty(jobs, ctx);
            false
        } else if !self.scheduled_tasks.is_empty() {
            #[cfg(feature = "trace_aggregation_update_stats")]
            {
                self.stats.schedule_task += self.scheduled_tasks.len();
            }
            ctx.for_each_task_all(
                self.scheduled_tasks.keys().copied(),
                "schedule tasks",
                |task, ctx| {
                    let parent_priority = self.scheduled_tasks[&task.id()];
                    ctx.schedule_task(&task, parent_priority);
                },
            );
            self.scheduled_tasks.clear();
            false
        } else if !self.pending_additions.is_empty() {
            // Last, so the additions are fully applied. Settling can queue parked removals, which
            // are processed afterwards.
            self.settle_pending_additions(ctx);
            false
        } else {
            true
        }
    }

    /// Balances the edge between two tasks. This checks if the graph invariant is still met for
    /// this edge and coverts a upper edge to a follower edge or vice versa. Balancing might
    /// triggers more changes to the structure.
    ///
    /// Before that, it nets follower debt against an inner edge of the same tasks. Both can exist
    /// at the same time when an addition and a removal of the edge raced (see module docs).
    ///
    /// It locks both tasks simultaneously to atomically change the edges.
    fn balance_edge(&mut self, ctx: &mut ExecuteContext<'_>, upper_id: TaskId, task_id: TaskId) {
        #[cfg(feature = "trace_aggregation_update")]
        let _span = trace_span!("process balance edge").entered();

        let (mut upper, mut task) = ctx.task_pair(
            upper_id,
            task_id,
            // For performance reasons this should stay `Meta` and not `All`
            AGGREGATION_UPDATE_CATEGORY,
        );
        self.check_optimization_pending(&upper);
        self.check_optimization_pending(&task);

        // Net debt against the inner edge
        let inner_count = task.get_upper(&upper_id).copied().unwrap_or_default();
        let follower_count = follower_count(&upper, task_id);
        let follower_count = {
            let (new_inner_count, new_follower_count) = net_debt(inner_count, follower_count);
            if new_inner_count != inner_count {
                #[cfg(feature = "trace_aggregation_update")]
                let _span = trace_span!("net debt").entered();

                upper.update_followers(task_id, |_| {
                    (new_follower_count != 0).then_some(new_follower_count)
                });
                if upper.is_followers_empty() {
                    ctx.note_maybe_collectible(&upper);
                }
                if new_inner_count == 0 {
                    // The inner edge was added by an addition that has been cancelled by a
                    // removal. Remove it again. `on_inner_edges_disappeared` handles the
                    // collectibility of `task`.
                    task.remove_upper(&upper_id);
                    drop(upper);
                    self.on_inner_edges_disappeared(ctx, task, Some(upper_id));
                    return;
                }
                task.update_upper(upper_id, |_| Some(new_inner_count));
            }
            new_follower_count
        };
        if follower_count < 0 {
            // Debt stays on the follower side until it's paid by the addition. There is no inner
            // edge (`net_debt` would have cancelled it), so there is nothing to place.
            return;
        }

        let upper_aggregation_number = get_aggregation_number(&upper);
        let task_aggregation_number = get_aggregation_number(&task);

        match edge_balance_side(upper_aggregation_number, task_aggregation_number) {
            Some(EdgeSide::Inner) => {
                // remove all follower edges
                let count = upper.remove_followers(&task_id).unwrap_or_default();
                if count == 0 {
                    return;
                }
                #[cfg(feature = "trace_aggregation_update")]
                let _span = trace_span!("make inner").entered();

                let count = u32::try_from(count).expect("follower count is positive here");
                self.maybe_optimize_task(upper.followers_len(), &mut upper);
                if upper.is_followers_empty() {
                    ctx.note_maybe_collectible(&upper);
                }

                let upper_ids = get_uppers(&upper);

                // Add the same amount of upper edges
                // Probe: neither endpoint of a new aggregation edge may be GC-deleted.
                // `balance_edge` is the one site holding both guards, so both are checked.
                upper.assert_not_deleted("balance_edge add upper (upper endpoint)");
                task.assert_not_deleted("balance_edge add upper (inner endpoint)");
                if task.update_upper_count(upper_id, count) {
                    self.maybe_optimize_task(task.upper_len(), &mut task);
                    // When this is a new inner node, update aggregated data and
                    // followers
                    let data = AggregatedDataUpdate::from_task(&mut task);
                    let followers = get_followers(&task);
                    let diff = data.apply(&mut upper, ctx.should_track_activeness(), self);

                    if !upper_ids.is_empty() && !diff.is_empty() {
                        // Notify uppers about changed aggregated data
                        self.push(
                            AggregatedDataUpdateJob {
                                upper_ids,
                                update: diff,
                            }
                            .into(),
                        );
                    }
                    if !followers.is_empty() {
                        // The followers of the new inner task are added to the upper. Counted as
                        // pending under the lock of the task, which published them.
                        self.register_pending_addition(&mut task, &followers);
                        self.push(AggregationUpdateJob::InnerOfUpperHasNewFollowers {
                            upper_id,
                            new_follower_ids: followers,
                        });
                    }

                    if ctx.should_track_activeness() && upper.is_active() {
                        // If the upper node is has `Activeness` we need to schedule the
                        // dirty tasks in the new dirty container
                        self.push_find_and_schedule_dirty(task_id);
                    }
                }
                let propagation = FollowerEdgePropagation::capture_lost_followers(
                    ctx,
                    &mut upper,
                    &Some(task_id),
                );
                drop(upper);
                drop(task);

                // The follower edge was removed: notify uppers and update the active count
                propagation.push_lost_followers(self, smallvec![task_id]);
            }
            Some(EdgeSide::Follower) => {
                // Remove the upper edge
                let count = task.remove_upper(&upper_id).unwrap_or_default();
                if count == 0 {
                    return;
                }
                #[cfg(feature = "trace_aggregation_update")]
                let _span = trace_span!("make follower").entered();

                if task.is_upper_empty() {
                    ctx.note_maybe_collectible(&task);
                }

                // Add the same amount of follower edges
                upper.assert_not_deleted("balance_edge add follower (upper endpoint)");
                task.assert_not_deleted("balance_edge add follower (follower endpoint)");
                let change = update_follower_count(
                    &mut upper,
                    task_id,
                    follower_delta(upper_id, task_id, count),
                );
                let new_follower = change.transition() == EdgeTransition::Appeared;
                // May optimize the task
                if new_follower {
                    self.maybe_optimize_task(upper.followers_len(), &mut upper);
                }
                let propagation = if new_follower {
                    FollowerEdgePropagation::capture_new_followers(
                        ctx,
                        &mut upper,
                        &smallvec![task_id],
                    )
                } else {
                    FollowerEdgePropagation::capture(ctx, &upper)
                };

                // Since this is no longer an inner node, update the aggregated data and
                // followers
                let data = AggregatedDataUpdate::from_task(&mut task).invert();
                let followers = get_followers(&task);
                let diff = data.apply(&mut upper, ctx.should_track_activeness(), self);
                drop(upper);
                // The followers of the task are removed from the upper, except those that the task
                // has a pending addition of.
                let parked = park_lost_followers(&mut task, || smallvec![upper_id], &followers);
                drop(task);
                if !propagation.upper_ids.is_empty() && !diff.is_empty() {
                    self.push(
                        AggregatedDataUpdateJob {
                            upper_ids: propagation.upper_ids.clone(),
                            update: diff,
                        }
                        .into(),
                    );
                }
                let followers = without_parked(followers, &parked);
                if !followers.is_empty() {
                    self.push(
                        InnerOfUppersLostFollowersJob {
                            upper_ids: smallvec![upper_id],
                            lost_follower_ids: followers,
                        }
                        .into(),
                    );
                }
                if new_follower {
                    // notify uppers about new follower and update the active count
                    propagation.push_new_followers(self, smallvec![task_id]);
                }
            }
            None => {
                #[cfg(feature = "trace_aggregation_update")]
                let _span = trace_span!("conflict").entered();

                // both nodes have the same aggregation number
                // We need to change the aggregation number of the task
                let current = task.get_aggregation_number().copied().unwrap_or_default();
                self.push(AggregationUpdateJob::UpdateAggregationNumber {
                    task_id,
                    base_aggregation_number: current.base + 1,
                    distance: None,
                });
            }
        }
    }

    /// Schedules the tasks if they're dirty.
    ///
    /// Only used when activeness is tracked.
    fn find_and_schedule_dirty(
        &mut self,
        jobs: SmallVec<[FindAndScheduleJob; 4]>,
        ctx: &mut ExecuteContext<'_>,
    ) {
        #[cfg(feature = "trace_find_and_schedule")]
        let mut spans: FxHashMap<TaskId, Option<Span>> = jobs
            .iter()
            .map(|job| (job.task_id, job.span.clone()))
            .collect();
        // For performance reasons this should stay `Meta` and not `All`
        ctx.for_each_task_meta(
            jobs.into_iter().map(|job| job.task_id),
            "find and schedule dirty",
            |task, ctx| {
                let task_id = task.id();
                // Enter the enqueue-time span and create a per-task child span with the
                // task description. Both guards must live until the end of the closure.
                #[cfg(feature = "trace_find_and_schedule")]
                let _trace = (
                    spans.remove(&task_id).flatten().map(|s| s.entered()),
                    trace_span!("find and schedule", %task_id, name = task.get_task_description())
                        .entered(),
                );
                self.find_and_schedule_dirty_internal(task_id, task, ctx);
            },
        );
    }

    fn find_and_schedule_dirty_internal(
        &mut self,
        task_id: TaskId,
        mut task: TaskGuard<'_>,
        ctx: &mut ExecuteContext<'_>,
    ) {
        // Task need to be scheduled if it's dirty or doesn't have output
        let dirty = task.is_dirty();
        let should_schedule = if let Some(parent_priority) = dirty {
            Some((TaskExecutionReason::ActivateDirty, parent_priority))
        } else if !task.has_output() {
            Some((
                TaskExecutionReason::ActivateInitial,
                ctx.get_current_task_priority(),
            ))
        } else {
            None
        };

        // if it has `Activeness` we can skip visiting the nested nodes since
        // this would already be scheduled by the `Activeness`
        let is_active_until_clean = task.is_active_until_clean();
        if !is_active_until_clean {
            let mut dirty_containers = task.dirty_containers().peekable();
            let is_empty = dirty_containers.peek().is_none();
            if !is_empty || dirty.is_some() {
                self.extend_find_and_schedule_dirty(dirty_containers);

                let activeness_state = task.activeness_state_mut_or_insert(task_id);
                activeness_state.set_active_until_clean();
            }
        }
        if let Some((reason, parent_priority)) = should_schedule {
            let description = EventDescription::new(|| task.get_task_desc_fn());
            if task.add_scheduled(reason, description) {
                drop(task);
                self.scheduled_tasks.insert(task_id, parent_priority);
            }
        }
    }

    fn aggregated_data_update(
        &mut self,
        upper_ids: TaskIdVec,
        ctx: &mut ExecuteContext<'_>,
        update: AggregatedDataUpdate,
    ) {
        // For performance reasons this should stay `Meta` and not `All`
        ctx.for_each_task_meta(
            upper_ids.iter().copied(),
            "aggregated data update",
            |mut upper, ctx| {
                self.check_optimization_pending(&upper);
                let diff = update.apply(&mut upper, ctx.should_track_activeness(), self);
                if !diff.is_empty() {
                    let upper_ids = get_uppers(&upper);
                    if !upper_ids.is_empty() {
                        self.push(
                            AggregatedDataUpdateJob {
                                upper_ids,
                                update: diff,
                            }
                            .into(),
                        );
                    }
                }
            },
        );
    }

    /// Removes one edge between `upper_id` and `lost_follower_id`.
    ///
    /// See the module docs for the removal steps and how debt is handled.
    fn inner_of_upper_lost_follower(
        &mut self,
        ctx: &mut ExecuteContext<'_>,
        lost_follower_id: TaskId,
        upper_id: TaskId,
    ) {
        #[cfg(feature = "trace_aggregation_update")]
        let _span = trace_span!("lost follower").entered();

        // STEP 1: inner edge
        let mut upper_ids = Some(upper_id);
        self.remove_inner_edges(ctx, lost_follower_id, &mut upper_ids);

        // STEP 2 and 3: follower edge or debt
        if upper_ids.is_some() {
            self.remove_follower_edges(ctx, upper_id, Some(lost_follower_id));
        }
    }

    /// Removes one edge between each of `upper_ids` and `lost_follower_id`.
    ///
    /// See the module docs for the removal steps and how debt is handled.
    fn inner_of_uppers_lost_follower(
        &mut self,
        ctx: &mut ExecuteContext<'_>,
        lost_follower_id: TaskId,
        mut upper_ids: TaskIdVec,
    ) {
        #[cfg(feature = "trace_aggregation_update")]
        let _span = trace_span!("lost follower (n uppers)", uppers = upper_ids.len()).entered();

        // STEP 1: inner edges
        self.remove_inner_edges(ctx, lost_follower_id, &mut upper_ids);

        // STEP 2 and 3: follower edges or debt
        for upper_id in upper_ids {
            self.remove_follower_edges(ctx, upper_id, Some(lost_follower_id));
        }
    }

    /// Removes one edge between `upper_id` and each of `lost_follower_ids`.
    ///
    /// See the module docs for the removal steps and how debt is handled.
    fn inner_of_upper_lost_followers(
        &mut self,
        ctx: &mut ExecuteContext<'_>,
        mut lost_follower_ids: TaskIdVec,
        upper_id: TaskId,
    ) {
        #[cfg(feature = "trace_aggregation_update")]
        let _span = trace_span!(
            "lost follower (n follower)",
            followers = lost_follower_ids.len()
        )
        .entered();

        // STEP 1: inner edges
        swap_retain(&mut lost_follower_ids, |&mut lost_follower_id| {
            let mut upper_ids = Some(upper_id);
            self.remove_inner_edges(ctx, lost_follower_id, &mut upper_ids);
            // keep the followers that have no inner edge to `upper_id`
            upper_ids.is_some()
        });

        // STEP 2 and 3: follower edges or debt
        if !lost_follower_ids.is_empty() {
            self.remove_follower_edges(ctx, upper_id, lost_follower_ids);
        }
    }

    /// Removal step 1: decrements the inner edge `F.upper[U]` for each `U` in `upper_ids` that has
    /// one. Those uppers are removed from `upper_ids`, the remaining ones have no inner edge and
    /// continue with the follower side ([`Self::remove_follower_edges`]).
    ///
    /// Locks only the follower task.
    fn remove_inner_edges<L: TaskIdList>(
        &mut self,
        ctx: &mut ExecuteContext<'_>,
        follower_id: TaskId,
        upper_ids: &mut L,
    ) {
        let mut follower = ctx.task(
            follower_id,
            // For performance reasons this should stay `Meta` and not `All`
            AGGREGATION_UPDATE_CATEGORY,
        );
        self.check_optimization_pending(&follower);

        // Inner edges are never negative, so a missing entry means "no inner edge".
        let mut removed_uppers = L::default();
        upper_ids.retain(|upper_id| {
            let mut is_inner = false;
            follower.update_upper(upper_id, |old| {
                let old = old?;
                is_inner = true;
                if old == 1 {
                    removed_uppers.push(upper_id);
                    return None;
                }
                Some(old - 1)
            });
            !is_inner
        });

        if removed_uppers.is_empty() {
            return;
        }
        self.on_inner_edges_disappeared(ctx, follower, removed_uppers);
    }

    /// Propagates that the inner edges between `removed_upper_ids` and the locked `follower` were
    /// removed: removes the follower's data from the uppers and the followers of the follower from
    /// the uppers.
    ///
    /// Takes the lock of the follower and releases it before locking the uppers.
    fn on_inner_edges_disappeared<L: TaskIdList>(
        &mut self,
        ctx: &mut ExecuteContext<'_>,
        mut follower: TaskGuard<'_>,
        removed_upper_ids: L,
    ) {
        let data = AggregatedDataUpdate::from_task(&mut follower);
        let followers = get_followers(&follower);
        // The followers are removed from the uppers, except those that the follower has a pending
        // addition of.
        let parked = park_lost_followers(
            &mut follower,
            || removed_upper_ids.iter_ids().collect(),
            &followers,
        );
        // if uppers became empty, it might be collectible, check now.
        if follower.is_upper_empty() {
            ctx.note_maybe_collectible(&follower);
        }
        drop(follower);
        // Outside of the lock
        let data = data.optimize().invert();

        if !data.is_empty() {
            // remove data from uppers
            let remove_data =
                |queue: &mut Self, mut upper: TaskGuard<'_>, ctx: &ExecuteContext<'_>| {
                    let diff = data.apply(&mut upper, ctx.should_track_activeness(), queue);
                    if !diff.is_empty() {
                        let upper_ids = get_uppers(&upper);
                        queue.push(
                            AggregatedDataUpdateJob {
                                upper_ids,
                                update: diff,
                            }
                            .into(),
                        )
                    }
                };
            if let Some(upper_id) = removed_upper_ids.single() {
                // For performance reasons this should stay `Meta` and not `All`
                let upper = ctx.task(upper_id, AGGREGATION_UPDATE_CATEGORY);
                self.check_optimization_pending(&upper);
                remove_data(self, upper, ctx);
            } else {
                // For performance reasons this should stay `Meta` and not `All`
                ctx.for_each_task_meta(
                    removed_upper_ids.iter_ids(),
                    "remove data from uppers",
                    |upper, ctx| {
                        self.check_optimization_pending(&upper);
                        remove_data(self, upper, ctx)
                    },
                );
            }
        }
        let followers = without_parked(followers, &parked);
        if !followers.is_empty() {
            if let Some(upper_id) = removed_upper_ids.single() {
                self.push(AggregationUpdateJob::InnerOfUpperLostFollowers {
                    upper_id,
                    lost_follower_ids: followers,
                });
            } else {
                self.push(
                    InnerOfUppersLostFollowersJob {
                        upper_ids: removed_upper_ids.into_vec(),
                        lost_follower_ids: followers,
                    }
                    .into(),
                );
            }
        }
    }

    /// Removal steps 2 and 3: decrements `U.followers[F]` for each of `lost_follower_ids`. These
    /// have no inner edge to `upper_id` (step 1 found none).
    ///
    /// When the decrement leaves debt, the addition of the edge has not been processed yet. If it
    /// concurrently added an inner edge in the meantime, a `BalanceEdge` nets both (see module
    /// docs).
    ///
    /// Locks the upper task, and afterwards the followers that were left with debt.
    fn remove_follower_edges<L: TaskIdList>(
        &mut self,
        ctx: &mut ExecuteContext<'_>,
        upper_id: TaskId,
        mut lost_follower_ids: L,
    ) {
        let mut upper = ctx.task(
            upper_id,
            // For performance reasons this should stay `Meta` and not `All`
            AGGREGATION_UPDATE_CATEGORY,
        );

        // STEP 2
        let mut removed_followers = L::default();
        let mut followers_with_debt = L::default();
        // Consume in swap-removal order. AutoMap's small linear representation also removes by
        // swapping: for IDs aligned with insertion order, visiting the swapped replacement next
        // avoids repeatedly scanning to the end. Other input/map histories need not benefit.
        lost_follower_ids.retain(|lost_follower_id| {
            let change = update_follower_count(&mut upper, lost_follower_id, -1);
            if change.transition() == EdgeTransition::Disappeared {
                removed_followers.push(lost_follower_id);
            }
            if change.is_debt() {
                followers_with_debt.push(lost_follower_id);
            }
            false
        });

        let propagation = if !removed_followers.is_empty() {
            // May optimize the task
            let followers_len = upper.followers_len();
            self.maybe_optimize_task_after_batch(
                followers_len + removed_followers.len(),
                followers_len,
                &mut upper,
            );
            if upper.is_followers_empty() {
                ctx.note_maybe_collectible(&upper);
            }
            Some(FollowerEdgePropagation::capture_lost_followers(
                ctx,
                &mut upper,
                &removed_followers,
            ))
        } else {
            None
        };
        drop(upper);

        if let Some(propagation) = propagation {
            propagation.push_lost_followers(self, removed_followers.into_vec());
        }

        // STEP 3
        #[cfg(test)]
        if !followers_with_debt.is_empty() {
            self.before_debt_recheck_for_testing(ctx);
        }
        for follower_id in followers_with_debt {
            self.balance_if_inner_edge(ctx, upper_id, follower_id);
        }
    }

    /// Pushes a `BalanceEdge` when `U.followers[F]` is debt. Called under the lock of `upper`
    /// after adding the inner edge `F.upper[U]`, so that `balance_edge` nets both (see module
    /// docs).
    fn balance_if_follower_debt(&mut self, upper: &TaskGuard<'_>, follower_id: TaskId) {
        if has_follower_debt(upper, follower_id) {
            self.push(AggregationUpdateJob::BalanceEdge {
                upper_id: upper.id(),
                task_id: follower_id,
            });
        }
    }

    /// Addition steps 3a and 3b: adds `count` to `U.followers[F]` under the lock of `upper`.
    ///
    /// Returns the change. When the edge appeared, the caller propagates it (steps 3c to 3f). When
    /// the addition only paid debt, the upper might have become collectible.
    fn add_follower_edge(
        &mut self,
        ctx: &mut ExecuteContext<'_>,
        upper: &mut TaskGuard<'_>,
        follower_id: TaskId,
        count: u32,
        operation: &str,
    ) -> FollowerCountChange {
        // STEP 3a
        upper.assert_not_deleted(operation);
        let change = update_follower_count(
            upper,
            follower_id,
            follower_delta(upper.id(), follower_id, count),
        );
        match change.transition() {
            EdgeTransition::Appeared => {
                // STEP 3b
                // May optimize the task
                self.maybe_optimize_task(upper.followers_len(), upper);
            }
            EdgeTransition::Unchanged | EdgeTransition::Disappeared => {
                debug_assert_ne!(change.transition(), EdgeTransition::Disappeared);
                // The addition only paid debt, or the edge already existed.
                if change.new == 0 && upper.is_followers_empty() {
                    ctx.note_maybe_collectible(upper);
                }
            }
        }
        change
    }

    /// Addition steps 6c to 6f: propagates that the inner edges between `added_upper_ids` and the
    /// locked `follower` were added. Mirrors [`Self::on_inner_edges_disappeared`]: adds the
    /// follower's data to the uppers and the followers of the follower to the uppers.
    ///
    /// Releases the lock of the follower before locking the uppers. Each upper is locked even when
    /// there is no data to add: that lock is the read of the follower side after writing the inner
    /// edge (see module docs).
    ///
    /// `is_any_upper_active` is whether an upper was seen active before. Returns it updated by
    /// checking the uppers again; the caller schedules the follower when it is `true` (step
    /// 6g).
    ///
    /// A single-edge list (`Option<TaskId>`) takes the code paths and jobs for one upper, a
    /// `TaskIdVec` those for several uppers (see [`TaskIdList::single_edge`]).
    fn on_inner_edges_appeared<L: TaskIdList>(
        &mut self,
        ctx: &mut ExecuteContext<'_>,
        mut follower: TaskGuard<'_>,
        added_upper_ids: L,
        mut is_any_upper_active: bool,
    ) -> bool {
        let follower_id = follower.id();
        // STEP 6c
        let data = AggregatedDataUpdate::from_task(&mut follower);
        let followers = get_followers(&follower);
        // STEP 6e is queued below. The follower publishes the addition of its followers to the
        // uppers, so it's counted as pending under its lock.
        if !followers.is_empty() {
            self.register_pending_addition(&mut follower, &followers);
        }
        drop(follower);
        // Outside of the lock
        let data = data.optimize();

        // STEP 6d and 6f
        let add_to_upper = |queue: &mut Self,
                            mut upper: TaskGuard<'_>,
                            ctx: &ExecuteContext<'_>,
                            is_any_upper_active: &mut bool| {
            queue.check_optimization_pending(&upper);
            queue.balance_if_follower_debt(&upper, follower_id);
            // STEP 6d
            if !data.is_empty() {
                let diff = data.apply(&mut upper, ctx.should_track_activeness(), queue);
                if !diff.is_empty() {
                    let upper_ids = get_uppers(&upper);
                    queue.push(
                        AggregatedDataUpdateJob {
                            upper_ids,
                            update: diff,
                        }
                        .into(),
                    );
                }
            }
            // STEP 6f
            // We need to check this again, since this might have changed in the meantime due to
            // race conditions
            if ctx.should_track_activeness() && !*is_any_upper_active && upper.is_active() {
                *is_any_upper_active = true;
            }
        };
        if let Some(upper_id) = added_upper_ids.single_edge() {
            // For performance reasons this should stay `Meta` and not `All`
            let upper = ctx.task(upper_id, AGGREGATION_UPDATE_CATEGORY);
            add_to_upper(self, upper, ctx, &mut is_any_upper_active);
        } else {
            // For performance reasons this should stay `Meta` and not `All`
            ctx.for_each_task_meta(
                added_upper_ids.iter_ids(),
                "add data to uppers",
                |upper, ctx| add_to_upper(self, upper, ctx, &mut is_any_upper_active),
            );
        }

        // STEP 6e
        if !followers.is_empty() {
            if let Some(upper_id) = added_upper_ids.single_edge() {
                self.push(AggregationUpdateJob::InnerOfUpperHasNewFollowers {
                    upper_id,
                    new_follower_ids: followers,
                });
            } else {
                self.push(
                    InnerOfUppersHasNewFollowersJob {
                        upper_ids: added_upper_ids.into_vec(),
                        new_follower_ids: followers,
                    }
                    .into(),
                );
            }
        }
        is_any_upper_active
    }

    /// Addition steps 6d and 6f of the handler for several followers: locks the upper once for all
    /// `inner_task_ids` whose inner edge to `upper_id` was added, adds their data (`data_updates`)
    /// and checks for debt of each of them. Like [`Self::on_inner_edges_appeared`], this lock is
    /// also the read of the follower side after writing the inner edges (see module docs).
    ///
    /// `is_upper_active` is whether the upper was seen active before. Returns it updated; the
    /// caller schedules the inner tasks when it is `true` (step 6g).
    fn on_inner_edges_appeared_on_upper(
        &mut self,
        ctx: &mut ExecuteContext<'_>,
        upper_id: TaskId,
        inner_task_ids: &[TaskId],
        data_updates: Vec<AggregatedDataUpdate>,
        mut is_upper_active: bool,
    ) -> bool {
        let mut upper = ctx.task(
            upper_id,
            // For performance reasons this should stay `Meta` and not `All`
            AGGREGATION_UPDATE_CATEGORY,
        );
        for &inner_task_id in inner_task_ids {
            self.balance_if_follower_debt(&upper, inner_task_id);
        }
        // add data to upper
        let diffs = data_updates
            .into_iter()
            .filter_map(|data| {
                let diff = data.apply(&mut upper, ctx.should_track_activeness(), self);
                (!diff.is_empty()).then_some(diff)
            })
            .collect::<Vec<_>>();
        if ctx.should_track_activeness() && !is_upper_active {
            // We need to check this again, since this might have changed in the meantime due to
            // race conditions
            is_upper_active = upper.is_active();
        }
        let upper_ids = if diffs.is_empty() {
            TaskIdVec::new()
        } else {
            get_uppers(&upper)
        };
        drop(upper);
        if !upper_ids.is_empty() {
            // Outside of the lock: merge the outgoing diffs into a single update for the uppers of
            // the upper, instead of cloning the list and enqueuing one job per diff. Each input
            // was already applied to the upper above, including intermediate effects.
            let update = AggregatedDataUpdate::merge_all(diffs);
            if !update.is_empty() {
                self.push(AggregatedDataUpdateJob { upper_ids, update }.into());
            }
        }
        is_upper_active
    }

    /// Pushes a `BalanceEdge` when there is an inner edge `F.upper[U]`. Called after creating debt
    /// in `U.followers[F]`, so that `balance_edge` nets both.
    ///
    /// Locks only the follower task.
    fn balance_if_inner_edge(
        &mut self,
        ctx: &mut ExecuteContext<'_>,
        upper_id: TaskId,
        follower_id: TaskId,
    ) {
        let follower = ctx.task(
            follower_id,
            // For performance reasons this should stay `Meta` and not `All`
            AGGREGATION_UPDATE_CATEGORY,
        );
        let has_inner_edge = follower.get_upper(&upper_id).is_some();
        drop(follower);
        if has_inner_edge {
            self.push(AggregationUpdateJob::BalanceEdge {
                upper_id,
                task_id: follower_id,
            });
        }
    }

    /// Batched version of `inner_of_upper_has_new_follower`.
    /// See detailed comments in that function, follow the STEP numbers.
    fn inner_of_uppers_has_new_follower<T: TaskIdWithOptionalCount + Clone, const N: usize>(
        &mut self,
        ctx: &mut ExecuteContext<'_>,
        new_follower_id: TaskId,
        mut upper_ids: SmallVec<[T; N]>,
    ) {
        if cfg!(feature = "aggregation_update_no_batch") {
            for upper_item in upper_ids {
                let (upper_id, count) = upper_item.task_id_and_count();
                self.inner_of_upper_has_new_follower(ctx, new_follower_id, upper_id, count);
            }
            return;
        }

        #[cfg(feature = "trace_aggregation_update")]
        let _span =
            trace_span!("process new follower (n uppers)", uppers = upper_ids.len()).entered();

        // STEP 1
        let mut min_follower_aggregation_number = {
            let follower = ctx.task(
                new_follower_id,
                // For performance reasons this should stay `Meta` and not `All`
                AGGREGATION_UPDATE_CATEGORY,
            );
            get_aggregation_number(&follower)
        };

        let mut upper_upper_ids_with_new_follower = FxHashMap::default();
        let mut tasks_for_which_increment_active_count = SmallVec::new();
        let mut is_active = false;
        loop {
            let mut upper_ids_with_min_aggregation_number = Vec::new();
            for upper_item in upper_ids.drain(..) {
                let (upper_id, count) = upper_item.task_id_and_count();
                // STEP 2
                let mut upper = ctx.task(
                    upper_id,
                    // For performance reasons this should stay `Meta` and not `All`
                    AGGREGATION_UPDATE_CATEGORY,
                );
                self.check_optimization_pending(&upper);
                // decide if it should be an inner or follower
                let upper_aggregation_number = get_aggregation_number(&upper);

                // STEP 3
                let write_side =
                    edge_write_side(upper_aggregation_number, min_follower_aggregation_number);
                if follower_add_side(&upper, write_side, new_follower_id) == EdgeSide::Follower {
                    // STEP 3a and 3b
                    // It's a follower of the upper node
                    let change = self.add_follower_edge(
                        ctx,
                        &mut upper,
                        new_follower_id,
                        count,
                        "inner_of_uppers_has_new_follower add follower",
                    );
                    let appeared = change.transition() == EdgeTransition::Appeared;
                    if appeared {
                        // STEP 3c
                        if ctx.should_track_activeness() {
                            // update active count
                            let has_active_count = upper.has_positive_active_count();

                            // STEP 3d
                            if has_active_count {
                                tasks_for_which_increment_active_count.push(new_follower_id);
                            }
                        }

                        // STEP 3e
                        // notify uppers about new follower
                        let upper_upper_ids = get_uppers(&upper);
                        if !upper_upper_ids.is_empty() {
                            for &upper_upper_id in &upper_upper_ids {
                                *upper_upper_ids_with_new_follower
                                    .entry(upper_upper_id)
                                    .or_insert(0) += 1;
                            }
                            self.register_pending_addition(&mut upper, &[new_follower_id]);
                        }
                    }
                    drop(upper);

                    // STEP 3f
                    // Balancing is only needed when they are equal or when the edge was only
                    // placed on the follower side to pay debt. Follower's aggregation number can
                    // increase concurrently, but that only makes the balancing obsolete, not
                    // incorrect.
                    if (appeared && write_side == EdgeSide::Inner)
                        || upper_aggregation_number == min_follower_aggregation_number
                    {
                        self.push(AggregationUpdateJob::BalanceEdge {
                            upper_id,
                            task_id: new_follower_id,
                        });
                    }
                } else {
                    // STEP 4
                    // It's an inner node, continue with the list
                    if ctx.should_track_activeness() && upper.is_active() {
                        is_active = true;
                    }
                    drop(upper);

                    upper_ids_with_min_aggregation_number
                        .push((upper_item, upper_aggregation_number));
                }
            }

            if upper_ids_with_min_aggregation_number.is_empty() {
                break;
            }

            #[cfg(test)]
            self.before_inner_write_for_testing(ctx);
            // STEP 5
            let mut new_follower = ctx.task(
                new_follower_id,
                // For performance reasons this should stay `Meta` and not `All`
                AGGREGATION_UPDATE_CATEGORY,
            );
            let follower_aggregation_number = get_aggregation_number(&new_follower);

            // STEP 6
            swap_retain(
                &mut upper_ids_with_min_aggregation_number,
                |(upper_item, min_upper_aggregation_number)| {
                    if edge_write_side(*min_upper_aggregation_number, follower_aggregation_number)
                        == EdgeSide::Follower
                    {
                        // Should be a follower.
                        upper_ids.push(upper_item.clone());
                        return false;
                    }
                    // STEP 6a
                    // Keeps the new uppers. Steps 6b ff are processed further down.
                    let (upper_id, count) = upper_item.task_id_and_count();
                    add_inner_edge(
                        &mut new_follower,
                        upper_id,
                        count,
                        "inner_of_uppers_has_new_follower add upper",
                    )
                },
            );
            let added_upper_ids: TaskIdVec = upper_ids_with_min_aggregation_number
                .iter()
                .map(|(upper_item, _)| upper_item.task_id_and_count().0)
                .collect();
            #[cfg(feature = "trace_aggregation_update")]
            let _span = trace_span!("new inner").entered();
            if !added_upper_ids.is_empty() {
                // STEP 6b
                let new_count = new_follower.upper_len();
                self.maybe_optimize_task_after_batch(
                    new_count - added_upper_ids.len(),
                    new_count,
                    &mut new_follower,
                );

                // STEP 6c to 6f
                is_active =
                    self.on_inner_edges_appeared(ctx, new_follower, added_upper_ids, is_active);
            } else {
                drop(new_follower);
            }

            if upper_ids.is_empty() {
                break;
            }
            min_follower_aggregation_number = follower_aggregation_number;
        }
        // STEP 6g
        if is_active {
            self.push_find_and_schedule_dirty(new_follower_id);
        }
        // STEP 3d
        if !tasks_for_which_increment_active_count.is_empty() {
            self.push(AggregationUpdateJob::IncreaseActiveCounts {
                task_ids: tasks_for_which_increment_active_count,
            });
        }
        // STEP 3e
        if !upper_upper_ids_with_new_follower.is_empty() {
            #[cfg(feature = "trace_aggregation_update")]
            let _span = trace_span!("new follower").entered();
            self.push(AggregationUpdateJob::InnerOfUppersHasNewFollowerWithCount {
                upper_ids: upper_upper_ids_with_new_follower.into_iter().collect(),
                new_follower_id,
            });
        }
    }

    /// Batched version of `inner_of_upper_has_new_follower`.
    /// See detailed comments in that function, follow the STEP numbers.
    fn inner_of_upper_has_new_followers<T: TaskIdWithOptionalCount, const N: usize>(
        &mut self,
        ctx: &mut ExecuteContext<'_>,
        new_follower_ids: SmallVec<[T; N]>,
        upper_id: TaskId,
    ) {
        if cfg!(feature = "aggregation_update_no_batch") {
            for new_follower_item in new_follower_ids {
                let (new_follower_id, count) = new_follower_item.task_id_and_count();
                self.inner_of_upper_has_new_follower(ctx, new_follower_id, upper_id, count);
            }
            return;
        }

        #[cfg(feature = "trace_aggregation_update")]
        let _span = trace_span!(
            "process new follower (n followers)",
            followers = new_follower_ids.len()
        )
        .entered();

        // STEP 1
        let mut followers_with_min_aggregation_number = new_follower_ids
            .into_iter()
            .map(|new_follower_entry| {
                let (new_follower_id, count) = new_follower_entry.task_id_and_count();
                let follower = ctx.task(
                    new_follower_id,
                    // For performance reasons this should stay `Meta` and not `All`
                    AGGREGATION_UPDATE_CATEGORY,
                );
                (new_follower_id, count, get_aggregation_number(&follower))
            })
            .collect::<SmallVec<[_; 4]>>();

        let mut is_active = false;
        let mut upper_data_updates = Vec::new();
        let mut upper_new_followers = FxHashMap::default();
        let mut inner_tasks = Vec::new();
        loop {
            let mut new_followers_of_upper_uppers = TaskIdVec::new();
            let mut follower_edge_propagation = None;
            let upper_aggregation_number;
            {
                // STEP 2
                let mut upper = ctx.task(
                    upper_id,
                    // For performance reasons this should stay `Meta` and not `All`
                    AGGREGATION_UPDATE_CATEGORY,
                );
                self.check_optimization_pending(&upper);

                // decide if it should be an inner or follower
                upper_aggregation_number = get_aggregation_number(&upper);

                // STEP 3
                followers_with_min_aggregation_number.retain(
                    |(follower_id, count, follower_aggregation_number)| {
                        let write_side =
                            edge_write_side(upper_aggregation_number, *follower_aggregation_number);
                        if follower_add_side(&upper, write_side, *follower_id) == EdgeSide::Inner {
                            // It's an inner node, continue with the list
                            return true;
                        }

                        // STEP 3a and 3b
                        // It's a follower of the upper node
                        let change = self.add_follower_edge(
                            ctx,
                            &mut upper,
                            *follower_id,
                            *count,
                            "inner_of_upper_has_new_followers add follower",
                        );
                        if change.transition() == EdgeTransition::Appeared {
                            // STEP 3d and 3e are enqueued with this vec
                            new_followers_of_upper_uppers.push(*follower_id);

                            // STEP 3f
                            if write_side == EdgeSide::Inner
                                || upper_aggregation_number == *follower_aggregation_number
                            {
                                // Balancing is only needed when they are equal or when the edge
                                // was only placed on the follower side to pay debt. This is not
                                // perfect from concurrent perspective, but we can accept a few
                                // incorrect invariants in the graph.
                                self.push(AggregationUpdateJob::BalanceEdge {
                                    upper_id,
                                    task_id: *follower_id,
                                })
                            }
                        }
                        false
                    },
                );

                if !new_followers_of_upper_uppers.is_empty() {
                    // STEP 3c
                    follower_edge_propagation =
                        Some(FollowerEdgePropagation::capture_new_followers(
                            ctx,
                            &mut upper,
                            &new_followers_of_upper_uppers,
                        ));
                }

                // STEP 4
                if ctx.should_track_activeness() && upper.is_active() {
                    is_active = true;
                }
            }
            let min_upper_aggregation_number = upper_aggregation_number;

            if let Some(propagation) = follower_edge_propagation {
                #[cfg(feature = "trace_aggregation_update")]
                let _span = trace_span!("new follower").entered();

                // STEP 3d and 3e
                // update active count and notify uppers about new followers
                propagation.push_new_followers_batched(self, new_followers_of_upper_uppers);
            }

            if followers_with_min_aggregation_number.is_empty() {
                break;
            }

            #[cfg(test)]
            self.before_inner_write_for_testing(ctx);
            #[cfg(feature = "trace_aggregation_update")]
            let _span = trace_span!("new inner").entered();
            swap_retain(
                &mut followers_with_min_aggregation_number,
                |&mut (new_follower_id, count, ref mut min_follower_aggregation_number)| {
                    // STEP 5
                    let mut new_follower = ctx.task(
                        new_follower_id,
                        // For performance reasons this should stay `Meta` and not `All`
                        AGGREGATION_UPDATE_CATEGORY,
                    );
                    let follower_aggregation_number = get_aggregation_number(&new_follower);

                    // STEP 6
                    if edge_write_side(min_upper_aggregation_number, follower_aggregation_number)
                        == EdgeSide::Follower
                    {
                        // It should be a follower
                        *min_follower_aggregation_number = follower_aggregation_number;
                        return true;
                    }

                    // STEP 6a
                    if add_inner_edge(
                        &mut new_follower,
                        upper_id,
                        count,
                        "inner_of_upper_has_new_followers add upper",
                    ) {
                        // STEP 6b
                        self.maybe_optimize_task(new_follower.upper_len(), &mut new_follower);

                        // STEP 6c
                        // It's a new upper
                        let data = AggregatedDataUpdate::from_task(&mut new_follower);
                        let children = get_followers(&new_follower);
                        // STEP 6e is queued below, for all new inner tasks together. Each of them
                        // publishes the addition of its followers, so it's counted as pending
                        // under its lock.
                        if !children.is_empty() {
                            self.register_pending_addition(&mut new_follower, &children);
                        }
                        drop(new_follower);
                        // Outside of the lock
                        let data = data.optimize();

                        // STEP 6d
                        if !data.is_empty() {
                            upper_data_updates.push(data);
                        }
                        // STEP 6e
                        for &child_id in &children {
                            *upper_new_followers.entry(child_id).or_insert(0) += 1;
                        }

                        // STEP 6f and 6g are enqueued with this vec
                        inner_tasks.push(new_follower_id);
                    }
                    false
                },
            );

            if followers_with_min_aggregation_number.is_empty() {
                break;
            }
        }
        if !upper_new_followers.is_empty() {
            // STEP 6e
            self.push(AggregationUpdateJob::InnerOfUpperHasNewFollowersWithCount {
                upper_id,
                new_follower_ids: upper_new_followers.into_iter().collect(),
            });
        }
        if !inner_tasks.is_empty() {
            // STEP 6d and 6f
            let is_active = self.on_inner_edges_appeared_on_upper(
                ctx,
                upper_id,
                &inner_tasks,
                upper_data_updates,
                is_active,
            );
            // STEP 6g
            if is_active {
                self.extend_find_and_schedule_dirty(inner_tasks);
            }
        }
    }

    fn inner_of_upper_has_new_follower(
        &mut self,
        ctx: &mut ExecuteContext<'_>,
        new_follower_id: TaskId,
        upper_id: TaskId,
        count: u32,
    ) {
        #[cfg(feature = "trace_aggregation_update")]
        let _span = trace_span!("process new follower").entered();

        // STEP 1
        // We do a one-off read of the follower to get the aggregation number.
        // Since we don't keep the lock, it might increase concurrently, so we can only assume that
        // this is the minimum aggregation number for this follower.
        let mut min_follower_aggregation_number = {
            let follower = ctx.task(
                new_follower_id,
                // For performance reasons this should stay `Meta` and not `All`
                AGGREGATION_UPDATE_CATEGORY,
            );
            get_aggregation_number(&follower)
        };

        // We only want to lock one task at a time, so we can only ensure a minimum follower
        // aggregation number + an exact upper aggregation number, or an exact follower aggregation
        // number + a minimum upper aggregation number. We want to decide based on
        // `upper_aggregation_number <= follower_aggregation_number`. To be sure we need to lock the
        // right one, but when we tried the incorrect one, the values might change concurrently.
        // To solve this, we need to try in a loop until we lock the right one and can guarantee the
        // correct relationship between the values.
        loop {
            // STEP 2
            let mut upper = ctx.task(
                upper_id,
                // For performance reasons this should stay `Meta` and not `All`
                AGGREGATION_UPDATE_CATEGORY,
            );
            self.check_optimization_pending(&upper);
            // decide if it should be an inner or follower
            let upper_aggregation_number = get_aggregation_number(&upper);

            // STEP 3
            let write_side =
                edge_write_side(upper_aggregation_number, min_follower_aggregation_number);
            if follower_add_side(&upper, write_side, new_follower_id) == EdgeSide::Follower {
                #[cfg(feature = "trace_aggregation_update")]
                let _span = trace_span!("new follower").entered();

                // STEP 3a and 3b
                // It's a follower of the upper node
                let change = self.add_follower_edge(
                    ctx,
                    &mut upper,
                    new_follower_id,
                    count,
                    "inner_of_upper_has_new_follower add follower",
                );
                if change.transition() == EdgeTransition::Appeared {
                    // STEP 3c
                    let propagation = FollowerEdgePropagation::capture_new_followers(
                        ctx,
                        &mut upper,
                        &smallvec![new_follower_id],
                    );
                    drop(upper);

                    // STEP 3d and 3e
                    // update active count and notify uppers about new follower
                    propagation.push_new_followers(self, smallvec![new_follower_id]);

                    // STEP 3f
                    // Balancing is only needed when they are equal or when the edge was only
                    // placed on the follower side to pay debt. Follower's aggregation number
                    // can increase concurrently, but that only makes the balancing obsolete,
                    // not incorrect.
                    if write_side == EdgeSide::Inner
                        || upper_aggregation_number == min_follower_aggregation_number
                    {
                        self.push(AggregationUpdateJob::BalanceEdge {
                            upper_id,
                            task_id: new_follower_id,
                        });
                    }
                }
                return;
            }

            // STEP 4
            // It's an inner node, continue with the list
            let is_active = ctx.should_track_activeness() && upper.is_active();
            drop(upper);
            let min_upper_aggregation_number = upper_aggregation_number;

            #[cfg(test)]
            self.before_inner_write_for_testing(ctx);
            // STEP 5
            let mut new_follower = ctx.task(
                new_follower_id,
                // For performance reasons this should stay `Meta` and not `All`
                AGGREGATION_UPDATE_CATEGORY,
            );
            let follower_aggregation_number = get_aggregation_number(&new_follower);

            // STEP 6
            if edge_write_side(min_upper_aggregation_number, follower_aggregation_number)
                == EdgeSide::Inner
            {
                #[cfg(feature = "trace_aggregation_update")]
                let _span = trace_span!("new inner").entered();

                // STEP 6a
                if add_inner_edge(
                    &mut new_follower,
                    upper_id,
                    count,
                    "inner_of_upper_has_new_follower add upper",
                ) {
                    // STEP 6b
                    self.maybe_optimize_task(new_follower.upper_len(), &mut new_follower);

                    // STEP 6c to 6f
                    let is_active =
                        self.on_inner_edges_appeared(ctx, new_follower, Some(upper_id), is_active);

                    // STEP 6g
                    if is_active {
                        self.push_find_and_schedule_dirty(new_follower_id);
                    }
                }
                return;
            }
            drop(new_follower);
            min_follower_aggregation_number = follower_aggregation_number;
        }
    }

    /// Decreases the active count of a task.
    ///
    /// Only used when activeness is tracked.
    fn decrease_active_count(&mut self, ctx: &mut ExecuteContext<'_>, task_id: TaskId) {
        #[cfg(feature = "trace_aggregation_update")]
        let _span = trace_span!("decrease active count").entered();

        let mut task = ctx.task(
            task_id,
            // For performance reasons this should stay `Meta` and not `All`
            AGGREGATION_UPDATE_CATEGORY,
        );
        self.check_optimization_pending(&task);
        let is_new = !task.is_active();
        let is_zero = task.add_active_count(task_id, -1) == 0;
        debug_assert!(
            !(is_new && is_zero),
            // This allows us to but the `if is_zero` block in the else branch of the `if is_new`
            // block below for fewer checks and less problems with the borrow checker.
            "A new Activeness will never be zero after decrementing"
        );
        if is_new {
            // A task is considered active while its active count is non-zero, even if negative.
            // So we need to make sure to schedule it here. That case is pretty rare and only
            // happens under extreme race conditions.
            self.find_and_schedule_dirty_internal(task_id, task, ctx);
        } else if is_zero {
            let followers = get_followers(&task);
            drop(task);
            if !followers.is_empty() {
                self.push(AggregationUpdateJob::DecreaseActiveCounts {
                    task_ids: followers,
                });
            }
        } else {
            drop(task);
        }
    }

    /// Increases the active count of a task.
    ///
    /// Only used when activeness is tracked.
    fn increase_active_count(
        &mut self,
        ctx: &mut ExecuteContext<'_>,
        task_id: TaskId,
        release_construction_ref: bool,
    ) {
        #[cfg(feature = "trace_aggregation_update")]
        let _span = trace_span!("increase active count").entered();

        let mut task = ctx.task(
            task_id,
            // For performance reasons this should stay Meta and not All.
            // persistent_task_type is now set eagerly in initialize_new_task.
            AGGREGATION_UPDATE_CATEGORY,
        );
        task.assert_not_deleted("increase_active_count");
        let is_new = !task.is_active();
        let is_positive_now = task.add_active_count(task_id, 1) == 1;
        if release_construction_ref {
            task.update_and_get_transient_ref_count(-1);
        }
        debug_assert!(
            !is_new || is_positive_now,
            // This allows us to nest the `if is_new` block below `if is_positive_now` for fewer
            // checks.
            "A new Activeness will always be positive after incrementing"
        );
        if is_positive_now {
            let followers = get_followers(&task);
            if is_new {
                // Fast path to schedule
                self.find_and_schedule_dirty_internal(task_id, task, ctx);
            } else {
                drop(task);
            }

            if !followers.is_empty() {
                self.push(AggregationUpdateJob::IncreaseActiveCounts {
                    task_ids: followers,
                });
            }
        }
    }

    fn update_aggregation_number(
        &mut self,
        ctx: &mut ExecuteContext<'_>,
        task_id: TaskId,
        base_effective_distance: Option<std::num::NonZero<u32>>,
        base_aggregation_number: u32,
    ) {
        #[cfg(feature = "trace_aggregation_update")]
        let _span =
            trace_span!("check update aggregation number", base_aggregation_number).entered();

        let mut task = ctx.task(
            task_id,
            // For performance reasons this should stay `Meta` and not `All`
            AGGREGATION_UPDATE_CATEGORY,
        );
        // Only balance and optimize jobs and normal operations update aggregation numbers. GC's
        // parallel collect runs neither, and its deferred rebalance starts from edges whose
        // endpoints were filtered for deletion, so reaching a deleted task means edge removal left
        // an aggregation or child edge to it.
        task.assert_not_deleted("update_aggregation_number");
        self.check_optimization_pending(&task);
        let current = task.get_aggregation_number().copied().unwrap_or_default();
        let old = current.effective;
        // The base aggregation number can only increase
        let mut base_aggregation_number = max(current.base, base_aggregation_number);
        let distance = base_effective_distance.map_or(current.distance, |d| d.get());
        // The wanted new distance is either the provided one or the old distance
        let aggregation_number = if is_aggregating_node(base_aggregation_number) {
            base_aggregation_number.saturating_add(distance)
        } else {
            // The new target effective aggregation number is base + distance
            let aggregation_number = base_aggregation_number.saturating_add(distance);
            if is_aggregating_node(aggregation_number) {
                base_aggregation_number = LEAF_NUMBER;
                LEAF_NUMBER.saturating_add(distance)
            } else {
                aggregation_number
            }
        };
        if old >= aggregation_number {
            if base_aggregation_number != current.base && distance != current.distance {
                task.set_aggregation_number(AggregationNumber {
                    base: base_aggregation_number,
                    distance,
                    effective: old,
                });
            }
        } else {
            #[cfg(feature = "trace_aggregation_update")]
            let _span = trace_span!(
                "update aggregation number",
                task = task.get_task_description(),
                old,
                aggregation_number
            )
            .entered();
            task.set_aggregation_number(AggregationNumber {
                base: base_aggregation_number,
                distance,
                effective: aggregation_number,
            });

            if !is_aggregating_node(old) && is_aggregating_node(aggregation_number) {
                // When converted from leaf to aggregating node, all children become
                // followers. A leaf is never an upper, so it has no follower edges (or debt)
                // yet. The children were already followers of the uppers, so the new edges
                // don't need to be propagated.
                let children: Vec<_> = task.iter_children().collect();
                for child_id in children {
                    let change = update_follower_count(&mut task, child_id, 1);
                    debug_assert_eq!(change.old, 0, "a leaf task has no follower edges");
                }
            }

            if is_aggregating_node(aggregation_number) {
                // followers might become inner nodes when the aggregation number is
                // increased. Debt doesn't need balancing, it stays on the follower side.
                for follower_id in iter_positive_followers(&task) {
                    self.push(AggregationUpdateJob::BalanceEdge {
                        upper_id: task_id,
                        task_id: follower_id,
                    });
                }
                let uppers = task.iter_upper();
                for (&upper_id, _count) in uppers {
                    self.push(AggregationUpdateJob::BalanceEdge { upper_id, task_id });
                }
            } else {
                for child_id in task.iter_children() {
                    self.push(AggregationUpdateJob::UpdateAggregationNumber {
                        task_id: child_id,
                        base_aggregation_number: aggregation_number + 1,
                        distance: None,
                    });
                }
            }
        }
    }

    /// Checks an task for optimization. Optimization ensures that the aggregation number is bigger
    /// than the number of upper edges. Increasing the aggregation reduces the number of upper
    /// edges, as it places the task in a bigger aggregation group. We want to avoid having too many
    /// upper edges as this amplifies the updates needed when changes to that task occur.
    fn optimize_task(&mut self, ctx: &mut ExecuteContext<'_>, task_id: TaskId) {
        #[cfg(feature = "trace_aggregation_update")]
        let _span = trace_span!("check optimize").entered();

        let mut task = ctx.task(
            task_id,
            // For performance reasons this should stay `Meta` and not `All`
            TaskDataCategory::Meta,
        );

        // Optimize jobs only target live tasks: GC's parallel collect never optimizes, and its
        // deferred rebalance starts from edges whose endpoints were filtered for deletion. An
        // optimization reaching a deleted task means edge removal left an aggregation edge to it.
        task.assert_not_deleted("optimize_task");
        // We are about to optimize, so optimization is no longer pending.
        task.set_optimization_pending(false);
        let aggregation_number = task.get_aggregation_number().copied().unwrap_or_default();
        if is_root_node(aggregation_number.effective) {
            return;
        }
        let follower_count = if is_aggregating_node(aggregation_number.effective) {
            let follower_count = task.followers_len();
            if follower_count == 0 {
                return;
            }
            follower_count
        } else {
            let children_count = task.children_len();
            if children_count == 0 {
                return;
            }
            children_count
        };
        let upper_count = task.upper_len();
        if upper_count <= 1
            || upper_count.saturating_sub(1) * follower_count
                <= max(
                    MAX_UPPERS_FOLLOWER_PRODUCT,
                    aggregation_number.effective as usize,
                )
        {
            // Doesn't need optimization
            return;
        }
        let uppers = get_uppers(&task);
        let follower = get_followers_with_aggregation_number(&task, aggregation_number.effective);
        drop(task);

        // Root uppers (persistent or transient) among `uppers`. Root followers are not counted.
        let mut root_uppers = 0;

        #[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord)]
        enum Type {
            Upper,
            Follower,
        }
        let mut aggregation_numbers = uppers
            .iter()
            .map(|&id| (id, Type::Upper))
            .chain(follower.iter().map(|&id| (id, Type::Follower)))
            .filter_map(|(task_id, ty)| {
                // Transient tasks never take part in the search for a new aggregation number.
                // Transient uppers are still checked for being roots (transient root and once
                // tasks are).
                if task_id.is_transient() && ty == Type::Follower {
                    return None;
                }
                let task = ctx.task(
                    task_id,
                    // For performance reasons this should stay `Meta` and not `All`
                    TaskDataCategory::Meta,
                );
                let n = get_aggregation_number(&task);
                if is_root_node(n) {
                    if ty == Type::Upper {
                        root_uppers += 1;
                    }
                    None
                } else if task_id.is_transient() {
                    None
                } else {
                    Some((n, ty))
                }
            })
            .collect::<Vec<_>>();

        // A root aggregates its whole subgraph, so this task stays an inner node of every root
        // upper, whatever its aggregation number is. Increasing the aggregation number can't
        // remove root upper edges, so count all root uppers as a single upper. Otherwise every
        // additional root over an existing subgraph would make large parts of that subgraph
        // look like they need optimization, and raising their aggregation numbers would
        // restructure the subgraph without reducing the number of upper edges.
        let upper_count = if root_uppers > 1 {
            // `root_uppers` counts a subset of `uppers`, so this can't underflow.
            upper_count - (root_uppers - 1)
        } else {
            upper_count
        };
        if upper_count <= 1
            || (upper_count - 1) * follower_count
                <= max(
                    MAX_UPPERS_FOLLOWER_PRODUCT,
                    aggregation_number.effective as usize,
                )
        {
            // Doesn't need optimization
            return;
        }

        aggregation_numbers.sort_unstable();

        let Some((mut new_aggregation_number, _)) = aggregation_numbers.first().copied() else {
            return;
        };
        let mut new_upper_count = upper_count;
        let mut new_follower_count = follower_count;

        // Find a new free spot for the aggregation number that doesn't conflict with any other
        for (n, ty) in aggregation_numbers {
            match n.cmp(&new_aggregation_number) {
                std::cmp::Ordering::Less => {}
                std::cmp::Ordering::Equal => new_aggregation_number += 1,
                std::cmp::Ordering::Greater => {
                    // This aggregation number would not conflict
                    // Is it within the limit?
                    let product = new_follower_count * new_upper_count.saturating_sub(1) * 2;
                    if new_follower_count == 0 || product <= new_aggregation_number as usize {
                        break;
                    } else if product < n as usize {
                        new_aggregation_number = product as u32;
                        break;
                    } else {
                        new_aggregation_number = n + 1;
                    }
                }
            }
            match ty {
                Type::Follower => new_follower_count -= 1,
                Type::Upper => new_upper_count -= 1,
            }
        }

        if aggregation_number.effective < new_aggregation_number {
            #[cfg(feature = "trace_aggregation_update")]
            let _span = trace_span!(
                "optimize",
                upper_count,
                old_aggregation_number = aggregation_number.effective,
                new_aggregation_number,
                upper_count,
                new_upper_count,
                follower_count,
                new_follower_count,
            )
            .entered();
            self.push(AggregationUpdateJob::UpdateAggregationNumber {
                task_id,
                base_aggregation_number: new_aggregation_number
                    .saturating_sub(aggregation_number.distance),
                distance: None,
            });
            // We want to make sure to optimize again after this change has been applied
            self.push_optimize_task_by_id(ctx, task_id);
        }
    }

    #[cfg(feature = "trace_aggregation_update_stats")]
    pub fn execute_with_stats(
        &mut self,
        ctx: &mut ExecuteContext<'_>,
    ) -> AggregationUpdateQueueStats {
        self.execute(ctx);
        take(&mut self.stats)
    }
}

impl AggregationUpdateQueue {
    /// Drains the queue, then schedules the tasks it invalidated.
    pub fn execute(&mut self, ctx: &mut ExecuteContext<'_>) {
        abort_on_aggregation_panic(|| while !self.process(ctx) {});
        self.schedule_invalidated_tasks(ctx);
    }

    /// Drains the queue like [`Self::execute`], but returns its invalidated tasks instead of
    /// scheduling them. They are already marked as scheduled, so the caller must schedule them.
    /// Use this to schedule them in one batch with other tasks, after all their dirty state has
    /// been propagated. Activation scheduling is unaffected.
    #[must_use]
    pub fn execute_without_scheduling(&mut self, ctx: &mut ExecuteContext<'_>) -> TasksToSchedule {
        abort_on_aggregation_panic(|| while !self.process(ctx) {});
        take(&mut self.invalidated_tasks)
    }

    fn schedule_invalidated_tasks(&mut self, ctx: &mut ExecuteContext<'_>) {
        if !self.invalidated_tasks.is_empty() {
            ctx.schedule_tasks(&take(&mut self.invalidated_tasks));
        }
    }
}

/// A drain can mutate the graph before panicking. Never let a per-task panic catcher resume
/// execution with that partial graph or abandon its remaining jobs. This synchronous boundary
/// has no async cancellation point; GC explicitly returns its deferred balance work instead.
fn abort_on_aggregation_panic<R>(f: impl FnOnce() -> R) -> R {
    struct AbortOnDrop;
    impl Drop for AbortOnDrop {
        fn drop(&mut self) {
            std::process::abort();
        }
    }
    let guard = AbortOnDrop;
    let result = f();
    std::mem::forget(guard);
    result
}

#[cfg(not(target_family = "wasm"))]
pub mod aggregation_queue;

trait TaskIdWithOptionalCount {
    fn task_id_and_count(&self) -> (TaskId, u32);
}

impl TaskIdWithOptionalCount for TaskId {
    fn task_id_and_count(&self) -> (TaskId, u32) {
        (*self, 1)
    }
}

impl TaskIdWithOptionalCount for (TaskId, u32) {
    fn task_id_and_count(&self) -> (TaskId, u32) {
        (self.0, self.1)
    }
}

/// A list of task ids for the edge steps of the aggregation update: a [`TaskIdVec`] for the
/// handlers of several edges, or an `Option<TaskId>` for the handlers of a single edge, which
/// avoids building a vector for one id.
///
/// The edge steps only collect ids from an input list of the same type, or of the same length
/// (e.g. the uppers whose inner edge appeared or disappeared), so an `Option` never has to hold
/// more than one id.
trait TaskIdList: Default + IntoIterator<Item = TaskId> {
    /// Adds an id. For `Option` the list must be empty.
    fn push(&mut self, task_id: TaskId);
    fn is_empty(&self) -> bool;
    fn len(&self) -> usize;
    /// Keeps only the ids for which `f` returns `true`. The order is not preserved.
    fn retain(&mut self, f: impl FnMut(TaskId) -> bool);
    /// Iterates the ids. Not named `iter`, which would shadow the slice method of `TaskIdVec`.
    fn iter_ids(&self) -> impl Iterator<Item = TaskId> + '_;
    /// The id when the list has exactly one, for the single-id fast paths.
    fn single(&self) -> Option<TaskId>;
    /// The id of a single-edge list (`Option<TaskId>`). Always `None` for a `TaskIdVec`, also when
    /// it holds one id, so that the handlers of several edges keep their batched code paths.
    fn single_edge(&self) -> Option<TaskId>;
    /// Converts into a [`TaskIdVec`], e.g. for a job payload.
    fn into_vec(self) -> TaskIdVec;
}

impl TaskIdList for TaskIdVec {
    fn push(&mut self, task_id: TaskId) {
        SmallVec::push(self, task_id);
    }

    fn is_empty(&self) -> bool {
        SmallVec::is_empty(self)
    }

    fn len(&self) -> usize {
        SmallVec::len(self)
    }

    fn retain(&mut self, mut f: impl FnMut(TaskId) -> bool) {
        swap_retain(self, |&mut task_id| f(task_id));
    }

    fn iter_ids(&self) -> impl Iterator<Item = TaskId> + '_ {
        self.as_slice().iter().copied()
    }

    fn single(&self) -> Option<TaskId> {
        if let [task_id] = self[..] {
            Some(task_id)
        } else {
            None
        }
    }

    fn single_edge(&self) -> Option<TaskId> {
        None
    }

    fn into_vec(self) -> TaskIdVec {
        self
    }
}

impl TaskIdList for Option<TaskId> {
    fn push(&mut self, task_id: TaskId) {
        debug_assert!(
            self.is_none(),
            "an Option<TaskId> list can only hold one task id"
        );
        *self = Some(task_id);
    }

    fn is_empty(&self) -> bool {
        self.is_none()
    }

    fn len(&self) -> usize {
        usize::from(self.is_some())
    }

    fn retain(&mut self, mut f: impl FnMut(TaskId) -> bool) {
        if let Some(task_id) = *self
            && !f(task_id)
        {
            *self = None;
        }
    }

    fn iter_ids(&self) -> impl Iterator<Item = TaskId> + '_ {
        Option::iter(self).copied()
    }

    fn single(&self) -> Option<TaskId> {
        *self
    }

    fn single_edge(&self) -> Option<TaskId> {
        *self
    }

    fn into_vec(self) -> TaskIdVec {
        self.into_iter().collect()
    }
}

/// The state of an upper task that is needed to propagate a change of its follower edges.
/// Captured under the lock of the upper task and pushed as jobs after the lock was released.
struct FollowerEdgePropagation {
    /// The upper task is active, so its followers have an increased active count.
    has_active_count: bool,
    /// The uppers of the upper task, which also follow the followers of the upper task.
    upper_ids: TaskIdVec,
    /// The upper task, when it counted the addition of the new followers to `upper_ids` as
    /// pending, see [`Self::capture_new_followers`]. The queue that applies it settles it.
    pending_owner: Option<TaskId>,
    /// The lost followers whose removal from `upper_ids` is parked, see
    /// [`Self::capture_lost_followers`].
    parked: ParkedFollowers,
}

impl FollowerEdgePropagation {
    fn capture(ctx: &ExecuteContext<'_>, upper: &TaskGuard<'_>) -> Self {
        Self {
            has_active_count: ctx.should_track_activeness() && upper.has_positive_active_count(),
            upper_ids: get_uppers(upper),
            pending_owner: None,
            parked: ParkedFollowers::new(),
        }
    }

    /// Captures the propagation of the new follower edges to `follower_ids` of the locked `upper`,
    /// and counts their addition to the uppers of `upper` as pending (see "Pending additions" in
    /// the module docs). The same `follower_ids` must be pushed.
    fn capture_new_followers(
        ctx: &ExecuteContext<'_>,
        upper: &mut TaskGuard<'_>,
        follower_ids: &TaskIdVec,
    ) -> Self {
        let mut this = Self::capture(ctx, upper);
        if !this.upper_ids.is_empty() && !follower_ids.is_empty() {
            publish_pending_addition(upper, follower_ids);
            this.pending_owner = Some(upper.id());
        }
        this
    }

    /// Captures the propagation of the lost follower edges to `follower_ids` of the locked
    /// `upper`. Parks the removals of those followers from the uppers of `upper` that `upper` has a
    /// pending addition of (see [`park_lost_followers`]).
    fn capture_lost_followers<L: TaskIdList>(
        ctx: &ExecuteContext<'_>,
        upper: &mut TaskGuard<'_>,
        follower_ids: &L,
    ) -> Self {
        let mut this = Self::capture(ctx, upper);
        if !this.upper_ids.is_empty() && upper.has_pending_follower_additions() {
            let follower_ids: TaskIdVec = follower_ids.iter_ids().collect();
            this.parked = park_lost_followers(upper, || this.upper_ids.clone(), &follower_ids);
        }
        this
    }

    /// Lets `queue` settle the pending addition of `follower_ids` that this propagation pushes.
    fn add_pending_addition_to(&self, queue: &mut AggregationUpdateQueue, follower_ids: &[TaskId]) {
        if let Some(owner) = self.pending_owner {
            queue.add_pending_addition(owner, follower_ids);
        }
    }

    /// Propagates that the follower edges to `follower_ids` appeared.
    fn push_new_followers(self, queue: &mut AggregationUpdateQueue, follower_ids: TaskIdVec) {
        match follower_ids[..] {
            [] => {}
            [new_follower_id] => {
                if self.has_active_count {
                    queue.push(AggregationUpdateJob::IncreaseActiveCount {
                        task: new_follower_id,
                        release_construction_ref: false,
                    });
                }
                if !self.upper_ids.is_empty() {
                    self.add_pending_addition_to(queue, &follower_ids);
                    queue.push(AggregationUpdateJob::InnerOfUppersHasNewFollower {
                        upper_ids: self.upper_ids,
                        new_follower_id,
                    });
                }
            }
            _ => self.push_new_followers_batched(queue, follower_ids),
        }
    }

    /// Like [`Self::push_new_followers`], but always pushes the jobs for several followers, also
    /// when `follower_ids` has only one. Used by the handler for several followers.
    fn push_new_followers_batched(
        self,
        queue: &mut AggregationUpdateQueue,
        follower_ids: TaskIdVec,
    ) {
        if follower_ids.is_empty() {
            return;
        }
        if self.upper_ids.is_empty() {
            // Only the active count needs `follower_ids`, so it doesn't need a clone.
            if self.has_active_count {
                queue.push(AggregationUpdateJob::IncreaseActiveCounts {
                    task_ids: follower_ids,
                });
            }
            return;
        }
        if self.has_active_count {
            queue.push(AggregationUpdateJob::IncreaseActiveCounts {
                task_ids: follower_ids.clone(),
            });
        }
        self.add_pending_addition_to(queue, &follower_ids);
        queue.push(
            InnerOfUppersHasNewFollowersJob {
                upper_ids: self.upper_ids,
                new_follower_ids: follower_ids,
            }
            .into(),
        );
    }

    /// Propagates that the follower edges to `follower_ids` disappeared.
    fn push_lost_followers(self, queue: &mut AggregationUpdateQueue, follower_ids: TaskIdVec) {
        if !self.parked.is_empty() {
            // Rare: some removals wait for pending additions. The active count changes now, and
            // the other followers are removed from the uppers.
            if self.has_active_count {
                queue.push(AggregationUpdateJob::DecreaseActiveCounts {
                    task_ids: follower_ids.clone(),
                });
            }
            let lost_follower_ids = without_parked(follower_ids, &self.parked);
            if !lost_follower_ids.is_empty() {
                queue.push(
                    InnerOfUppersLostFollowersJob {
                        upper_ids: self.upper_ids,
                        lost_follower_ids,
                    }
                    .into(),
                );
            }
            return;
        }
        match follower_ids[..] {
            [] => {}
            [lost_follower_id] => {
                if self.has_active_count {
                    queue.push(AggregationUpdateJob::DecreaseActiveCount {
                        task: lost_follower_id,
                    });
                }
                if !self.upper_ids.is_empty() {
                    queue.push(AggregationUpdateJob::InnerOfUppersLostFollower {
                        upper_ids: self.upper_ids,
                        lost_follower_id,
                    });
                }
            }
            _ => {
                if self.upper_ids.is_empty() {
                    // Only the active count needs `follower_ids`, so it doesn't need a clone.
                    if self.has_active_count {
                        queue.push(AggregationUpdateJob::DecreaseActiveCounts {
                            task_ids: follower_ids,
                        });
                    }
                    return;
                }
                if self.has_active_count {
                    queue.push(AggregationUpdateJob::DecreaseActiveCounts {
                        task_ids: follower_ids.clone(),
                    });
                }
                queue.push(
                    InnerOfUppersLostFollowersJob {
                        upper_ids: self.upper_ids,
                        lost_follower_ids: follower_ids,
                    }
                    .into(),
                );
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use rustc_hash::{FxHashMap, FxHashSet};
    use smallvec::{SmallVec, smallvec};
    use turbo_tasks::{CellId, TaskId, TraitTypeId, ValueTypeId};

    use super::{AggregatedDataUpdate, CollectiblesUpdateVec, sum_collectibles_update};
    use crate::data::{CellRef, CollectibleRef};

    /// Models the collectibles part of `AggregatedDataUpdate::apply`: applies `update` to the
    /// counts of an upper and returns the keys whose presence (count > 0) flipped, in order.
    fn apply(upper: &mut FxHashMap<u32, i32>, update: &[(u32, i32)]) -> Vec<u32> {
        let mut flips = Vec::new();
        for &(key, count) in update {
            let old = upper.get(&key).copied().unwrap_or(0);
            let new = old + count;
            if (old <= 0 && new > 0) || (old > 0 && new <= 0) {
                flips.push(key);
            }
            if new == 0 {
                upper.remove(&key);
            } else {
                upper.insert(key, new);
            }
        }
        flips
    }

    fn presence_changes(before: &FxHashMap<u32, i32>, after: &FxHashMap<u32, i32>) -> Vec<u32> {
        let mut keys: Vec<u32> = before
            .keys()
            .chain(after.keys())
            .copied()
            .collect::<FxHashSet<_>>()
            .into_iter()
            .filter(|k| {
                (before.get(k).copied().unwrap_or(0) > 0)
                    != (after.get(k).copied().unwrap_or(0) > 0)
            })
            .collect();
        keys.sort_unstable();
        keys
    }

    /// The update `from_task` builds: own entries, then `+1` per positive aggregated entry.
    fn from_task_update(own: &[(u32, i32)], aggregated_positive: &[u32]) -> Vec<(u32, i32)> {
        own.iter()
            .copied()
            .chain(aggregated_positive.iter().map(|&k| (k, 1)))
            .collect()
    }

    fn invert(update: &[(u32, i32)]) -> Vec<(u32, i32)> {
        update.iter().map(|&(k, c)| (k, -c)).collect()
    }

    /// The summed update as a map, so results can be compared independently of their order.
    fn as_map(update: &[(u32, i32)]) -> FxHashMap<u32, i32> {
        let mut map = FxHashMap::default();
        for &(key, count) in update {
            assert!(
                map.insert(key, count).is_none(),
                "duplicate key {key} in the summed update"
            );
        }
        map
    }

    /// Checks that `sum_collectibles_update` sums per key and drops zeros, and that the summed
    /// update and its inversion (`optimize()` then `invert()`) have the same effect on `start` as
    /// the unsummed ones: equal final counts, equal sets of keys whose presence changed, and every
    /// such key still flips.
    fn assert_equivalent(start: &FxHashMap<u32, i32>, update: &[(u32, i32)]) {
        let summed = sum_collectibles_update(SmallVec::from_slice(update));
        let mut expected = FxHashMap::default();
        for &(key, count) in update {
            *expected.entry(key).or_insert(0) += count;
        }
        expected.retain(|_, count| *count != 0);
        assert_eq!(as_map(&summed), expected);

        let mut old_upper = start.clone();
        apply(&mut old_upper, update);
        let mut new_upper = start.clone();
        let new_flips = apply(&mut new_upper, &summed);
        assert_eq!(old_upper, new_upper, "final counts differ");
        let changes = presence_changes(start, &new_upper);
        assert_eq!(presence_changes(start, &old_upper), changes);
        // Every key whose presence changed is still invalidated by the summed update.
        assert!(changes.iter().all(|k| new_flips.contains(k)));

        // Removing the task from the upper again (`invert()`) restores the start state.
        let after_add = new_upper.clone();
        apply(&mut old_upper, &invert(update));
        let new_flips_inv = apply(&mut new_upper, &invert(&summed));
        assert_eq!(old_upper, *start);
        assert_eq!(new_upper, *start);
        let changes_inv = presence_changes(&after_add, start);
        assert!(changes_inv.iter().all(|k| new_flips_inv.contains(k)));
    }

    #[test]
    fn optimize_sums_per_key_and_drops_zeros() {
        let update = [(1, -1), (2, 1), (1, 1), (3, 2), (2, -1), (3, 1)];
        let summed = sum_collectibles_update(SmallVec::from_slice(&update));
        assert_eq!(summed.as_slice(), [(3, 3)]);
    }

    #[test]
    fn optimize_mixed_signs_and_counts() {
        let update = [(1, -2), (1, 1), (1, 1), (2, 5), (2, -3), (4, -1)];
        let summed = sum_collectibles_update(SmallVec::from_slice(&update));
        assert_eq!(as_map(&summed), [(2, 2), (4, -1)].into_iter().collect());
    }

    #[test]
    fn optimize_empty_and_single_entry() {
        let empty = sum_collectibles_update(SmallVec::<[(u32, i32); 1]>::new());
        assert!(empty.is_empty());
        assert!(!empty.spilled());
        let single = sum_collectibles_update(smallvec![(7u32, 3)]);
        assert_eq!(single.as_slice(), [(7, 3)]);
        assert!(!single.spilled());
        assert!(sum_collectibles_update(smallvec![(7u32, 0)]).is_empty());
    }

    #[test]
    fn optimize_reuses_the_allocation() {
        let update: SmallVec<[(u32, i32); 1]> = smallvec![(1, 1), (2, 1), (1, 1), (3, -1)];
        assert!(update.spilled());
        let ptr = update.as_ptr();
        let summed = sum_collectibles_update(update);
        assert_eq!(summed.as_ptr(), ptr);
        assert_eq!(
            as_map(&summed),
            [(1, 2), (2, 1), (3, -1)].into_iter().collect()
        );
    }

    #[test]
    fn optimize_keeps_disjoint_keys() {
        let update: Vec<(u32, i32)> = (0..200).map(|k| (k, (k as i32 % 3) + 1)).collect();
        let summed = sum_collectibles_update(SmallVec::from_slice(&update));
        assert_eq!(as_map(&summed), as_map(&update));
    }

    #[test]
    fn optimize_drops_cancelled_collectibles() {
        // A task that dropped the collectibles of its subgraph: one negative own count for each
        // positive aggregated collectible, plus a few collectibles it didn't drop.
        let own: Vec<(u32, i32)> = (0..1000).map(|k| (k, -1)).collect();
        let aggregated: Vec<u32> = (0..1004).collect();
        let update = from_task_update(&own, &aggregated);
        assert_eq!(update.len(), 2004);

        let summed = sum_collectibles_update(SmallVec::from_slice(&update));
        assert_eq!(
            as_map(&summed),
            (1000..1004).map(|k| (k, 1)).collect::<FxHashMap<_, _>>()
        );
        assert_equivalent(&FxHashMap::default(), &update);
    }

    #[test]
    fn optimize_matches_unoptimized_update() {
        // Mixed-sign own counts; some keys only own, some only aggregated, some both.
        let own = [(1, -1), (2, -1), (3, -2), (4, 1), (5, 3), (9, -1)];
        let aggregated = [1, 2, 3, 6, 7];
        let update = from_task_update(&own, &aggregated);

        let empty = FxHashMap::default();
        assert_equivalent(&empty, &update);

        // A nonempty upper, including positive, larger and negative counts.
        let nonempty: FxHashMap<u32, i32> = [(1, 1), (3, 2), (4, -1), (6, -1), (8, 1), (9, 1)]
            .into_iter()
            .collect();
        assert_equivalent(&nonempty, &update);

        // Only own or only aggregated collectibles.
        assert_equivalent(&nonempty, &from_task_update(&own, &[]));
        assert_equivalent(&nonempty, &from_task_update(&[], &aggregated));
    }

    fn collectible(index: u32) -> CollectibleRef {
        CollectibleRef {
            collectible_type: TraitTypeId::new(1).unwrap(),
            cell: CellRef {
                task: TaskId::new(1).unwrap(),
                cell: CellId::new(ValueTypeId::new(1).unwrap(), index),
            },
        }
    }

    fn real_collectibles(update: &AggregatedDataUpdate) -> FxHashMap<CollectibleRef, i32> {
        update.collectibles_update.iter().copied().collect()
    }

    #[test]
    fn optimize_and_invert_real_update() {
        let task_id = TaskId::new(5).unwrap();
        let a = collectible(1);
        let b = collectible(2);
        let c = collectible(3);
        let update = AggregatedDataUpdate::new()
            .collectibles_update(smallvec![(a, -1), (b, 2), (a, 1), (c, -1), (b, -1)])
            .dirty_container_update(task_id, 1, 0)
            .optimize();
        assert_eq!(
            real_collectibles(&update),
            [(b, 1), (c, -1)].into_iter().collect()
        );
        let dirty = update.dirty_container_update.unwrap();
        assert_eq!(dirty.task_id, task_id);
        assert_eq!(dirty.dirty_count, 1);
        assert_eq!(dirty.current_session_clean_count, 0);

        let inverted = update.invert();
        assert_eq!(
            real_collectibles(&inverted),
            [(b, -1), (c, 1)].into_iter().collect()
        );
        let dirty = inverted.dirty_container_update.unwrap();
        assert_eq!(dirty.task_id, task_id);
        assert_eq!(dirty.dirty_count, -1);
        assert_eq!(dirty.current_session_clean_count, 0);

        assert!(
            AggregatedDataUpdate::new()
                .collectibles_update(smallvec![(a, -1), (a, 1)])
                .optimize()
                .is_empty()
        );
        assert!(AggregatedDataUpdate::new().optimize().is_empty());
    }

    fn merged(updates: impl IntoIterator<Item = AggregatedDataUpdate>) -> AggregatedDataUpdate {
        let mut result = AggregatedDataUpdate::new();
        for update in updates {
            result.merge(update);
        }
        result.optimize()
    }

    fn dirty_counts(update: &AggregatedDataUpdate) -> Option<(TaskId, i32, i32)> {
        update
            .dirty_container_update
            .map(|u| (u.task_id, u.dirty_count, u.current_session_clean_count))
    }

    #[test]
    fn merge_sums_dirty_container_updates() {
        let task_id = TaskId::new(5).unwrap();
        let update = merged([
            AggregatedDataUpdate::new().dirty_container_update(task_id, 1, 0),
            AggregatedDataUpdate::new().dirty_container_update(task_id, 0, 1),
        ]);
        assert_eq!(dirty_counts(&update), Some((task_id, 1, 1)));

        // Only one side has a dirty container update.
        let update = merged([
            AggregatedDataUpdate::new(),
            AggregatedDataUpdate::new().dirty_container_update(task_id, -1, 0),
            AggregatedDataUpdate::new(),
        ]);
        assert_eq!(dirty_counts(&update), Some((task_id, -1, 0)));
    }

    #[test]
    fn merge_cancels_opposite_updates() {
        let task_id = TaskId::new(5).unwrap();
        let a = collectible(1);
        let b = collectible(2);
        let update = merged([
            AggregatedDataUpdate::new()
                .collectibles_update(smallvec![(a, 1)])
                .dirty_container_update(task_id, 1, 1),
            AggregatedDataUpdate::new()
                .collectibles_update(smallvec![(a, -1), (b, 1)])
                .dirty_container_update(task_id, -1, -1),
        ]);
        assert_eq!(dirty_counts(&update), None);
        assert_eq!(real_collectibles(&update), [(b, 1)].into_iter().collect());

        let update = merged([
            AggregatedDataUpdate::new()
                .collectibles_update(smallvec![(a, 1), (b, -1)])
                .dirty_container_update(task_id, 1, 0),
            AggregatedDataUpdate::new()
                .collectibles_update(smallvec![(b, 1), (a, -1)])
                .dirty_container_update(task_id, -1, 0),
        ]);
        assert!(update.is_empty());
    }

    #[test]
    fn merge_sums_collectibles() {
        let a = collectible(1);
        let b = collectible(2);
        let c = collectible(3);
        let update = merged([
            AggregatedDataUpdate::new().collectibles_update(smallvec![(a, 1), (b, 1)]),
            AggregatedDataUpdate::new().collectibles_update(smallvec![(a, 1), (c, -1)]),
            AggregatedDataUpdate::new().collectibles_update(smallvec![(b, -1)]),
        ]);
        assert_eq!(dirty_counts(&update), None);
        assert_eq!(
            real_collectibles(&update),
            [(a, 2), (c, -1)].into_iter().collect()
        );
        assert_eq!(update.collectibles_update.len(), 2);

        assert!(merged([AggregatedDataUpdate::new(), AggregatedDataUpdate::new()]).is_empty());
    }

    #[test]
    fn merge_appends_smaller_into_larger() {
        let a = collectible(1);
        let b = collectible(2);
        let c = collectible(3);
        // Capacity above the inline size, so the list is on the heap and its pointer is stable.
        let mut larger = CollectiblesUpdateVec::with_capacity(8);
        larger.extend([(b, 1), (c, 1), (a, -1)]);
        let larger_ptr = larger.as_ptr();
        let mut update = AggregatedDataUpdate::new().collectibles_update(smallvec![(a, 1)]);
        update.merge(AggregatedDataUpdate::new().collectibles_update(larger));
        assert_eq!(update.collectibles_update.len(), 4);
        // The smaller list was appended to the larger one, reusing its allocation.
        assert_eq!(update.collectibles_update.as_ptr(), larger_ptr);
        let update = update.optimize();
        assert_eq!(
            real_collectibles(&update),
            [(b, 1), (c, 1)].into_iter().collect()
        );
    }

    #[test]
    fn merge_all_empty_and_single() {
        assert!(AggregatedDataUpdate::merge_all(Vec::new()).is_empty());

        // A single update is returned as is, without being optimized.
        let task_id = TaskId::new(5).unwrap();
        let a = collectible(1);
        let update = AggregatedDataUpdate::merge_all(vec![
            AggregatedDataUpdate::new()
                .collectibles_update(smallvec![(a, 1), (a, -1)])
                .dirty_container_update(task_id, 1, 0),
        ]);
        assert_eq!(update.collectibles_update.as_slice(), [(a, 1), (a, -1)]);
        assert_eq!(dirty_counts(&update), Some((task_id, 1, 0)));
    }

    #[test]
    fn merge_all_sums_and_cancels() {
        let task_id = TaskId::new(5).unwrap();
        let a = collectible(1);
        let b = collectible(2);
        let c = collectible(3);
        let d = collectible(4);
        // The update with the most collectibles is not the first one. It has enough spare
        // capacity for all entries, so its allocation is used for the result.
        let mut largest = CollectiblesUpdateVec::with_capacity(16);
        largest.extend([(b, 1), (c, 1), (d, -1), (a, 1)]);
        let largest_ptr = largest.as_ptr();
        let updates = vec![
            AggregatedDataUpdate::new()
                .collectibles_update(smallvec![(a, 1)])
                .dirty_container_update(task_id, 1, 0),
            AggregatedDataUpdate::new().collectibles_update(largest),
            AggregatedDataUpdate::new()
                .collectibles_update(smallvec![(b, -1), (d, 1)])
                .dirty_container_update(task_id, 0, 1),
        ];
        let update = AggregatedDataUpdate::merge_all(updates);
        assert_eq!(dirty_counts(&update), Some((task_id, 1, 1)));
        assert_eq!(
            real_collectibles(&update),
            [(a, 2), (c, 1)].into_iter().collect()
        );
        assert_eq!(update.collectibles_update.len(), 2);
        assert_eq!(update.collectibles_update.as_ptr(), largest_ptr);

        let update = AggregatedDataUpdate::merge_all(vec![
            AggregatedDataUpdate::new()
                .collectibles_update(smallvec![(a, 1)])
                .dirty_container_update(task_id, 1, 1),
            AggregatedDataUpdate::new()
                .collectibles_update(smallvec![(a, -1)])
                .dirty_container_update(task_id, -1, -1),
        ]);
        assert!(update.is_empty());
    }
}

/// Deterministic tests of removals that overtake their additions. They run the real queue on a
/// real backend, but control the order of the jobs, and check the raw edge counts afterwards.
#[cfg(test)]
mod follower_debt_tests {
    use std::{cell::RefCell, sync::Arc};

    use smallvec::{SmallVec, smallvec};
    use turbo_tasks::{CellId, TaskId, TraitTypeId, TurboTasks, ValueTypeId, event::Event};

    use super::{
        AggregationUpdateJob, AggregationUpdateQueue, InnerOfUppersLostFollowersJob,
        update_follower_count,
    };
    use crate::{
        backend::{
            BackendOptions, StorageMode, TaskDataCategory, TurboTasksBackend,
            operation::ExecuteContext,
            storage_schema::{ActivenessAccessors, TaskStorageAccessors},
        },
        data::{
            AggregationNumber, CellRef, CollectibleRef, Dirtyness, InProgressState,
            InProgressStateInner, OutputValue,
        },
        noop_backing_storage,
    };

    const ROOT: u32 = u32::MAX;
    /// An aggregating upper.
    pub(super) const UPPER: u32 = 100;
    /// A follower that is placed as inner edge below `UPPER`.
    pub(super) const INNER: u32 = 10;
    /// A follower that is placed as follower edge below `UPPER`.
    pub(super) const FOLLOWER: u32 = 200;

    pub(super) fn id(id: u32) -> TaskId {
        TaskId::new(id).unwrap()
    }

    pub(super) fn collectible() -> CollectibleRef {
        CollectibleRef {
            collectible_type: TraitTypeId::new(1).unwrap(),
            cell: CellRef {
                task: id(1000),
                cell: CellId::new(ValueTypeId::new(1).unwrap(), 0),
            },
        }
    }

    /// Creates a backend with the given tasks `(id, aggregation number)`. Every task emits one
    /// collectible, so it's visible in the aggregated collectibles of an upper whether a task is
    /// aggregated.
    pub(super) fn setup(tasks: &[(u32, u32)]) -> Arc<TurboTasks<TurboTasksBackend>> {
        setup_with_data(tasks, true)
    }

    pub(super) fn setup_with_data(
        tasks: &[(u32, u32)],
        emit: bool,
    ) -> Arc<TurboTasks<TurboTasksBackend>> {
        setup_with_storage(tasks, emit, StorageMode::ReadOnly)
    }

    fn setup_with_storage(
        tasks: &[(u32, u32)],
        emit: bool,
        storage_mode: StorageMode,
    ) -> Arc<TurboTasks<TurboTasksBackend>> {
        let tt = TurboTasks::new(TurboTasksBackend::new(
            BackendOptions {
                storage_mode: Some(storage_mode),
                num_workers: Some(1),
                small_preallocation: true,
                ..Default::default()
            },
            noop_backing_storage(),
        ));
        for &(task_id, _) in tasks {
            tt.backend()
                .storage
                .access_mut(id(task_id))
                .flags
                .set_restored(TaskDataCategory::All);
        }
        {
            let mut ctx = ExecuteContext::new(&tt);
            for &(task_id, aggregation_number) in tasks {
                let mut task = ctx.task(id(task_id), TaskDataCategory::All);
                task.set_aggregation_number(AggregationNumber {
                    base: aggregation_number,
                    distance: 0,
                    effective: aggregation_number,
                });
                if emit {
                    let _ = task.update_collectibles_positive_crossing(collectible(), 1);
                }
            }
        }
        tt
    }

    pub(super) fn run(
        tt: &TurboTasks<TurboTasksBackend>,
        jobs: impl IntoIterator<Item = AggregationUpdateJob>,
    ) {
        let mut ctx = ExecuteContext::new(tt);
        let mut queue = AggregationUpdateQueue::new_without_optimizations();
        queue.extend(jobs);
        queue.execute(&mut ctx);
    }

    pub(super) fn followers(tt: &TurboTasks<TurboTasksBackend>, upper: u32) -> Vec<(TaskId, i32)> {
        let mut ctx = ExecuteContext::new(tt);
        let task = ctx.task(id(upper), TaskDataCategory::Meta);
        let mut followers: Vec<_> = task.iter_followers().map(|(&id, &c)| (id, c)).collect();
        followers.sort();
        followers
    }

    pub(super) fn uppers(tt: &TurboTasks<TurboTasksBackend>, task: u32) -> Vec<(TaskId, u32)> {
        let mut ctx = ExecuteContext::new(tt);
        let task = ctx.task(id(task), TaskDataCategory::Meta);
        let mut uppers: Vec<_> = task.iter_upper().map(|(&id, &c)| (id, c)).collect();
        uppers.sort();
        uppers
    }

    /// The aggregated collectible count of `upper`, i.e. how many inner tasks it aggregates.
    pub(super) fn aggregated(tt: &TurboTasks<TurboTasksBackend>, upper: u32) -> i32 {
        let mut ctx = ExecuteContext::new(tt);
        let task = ctx.task(id(upper), TaskDataCategory::Meta);
        task.get_aggregated_collectibles(&collectible())
            .copied()
            .unwrap_or_default()
    }

    pub(super) fn add(upper: u32, follower: u32) -> AggregationUpdateJob {
        AggregationUpdateJob::InnerOfUpperHasNewFollowers {
            upper_id: id(upper),
            new_follower_ids: smallvec![id(follower)],
        }
    }

    fn add_count(upper: u32, follower: u32, count: u32) -> AggregationUpdateJob {
        AggregationUpdateJob::InnerOfUpperHasNewFollowersWithCount {
            upper_id: id(upper),
            new_follower_ids: smallvec![(id(follower), count)],
        }
    }

    pub(super) fn remove(upper: u32, follower: u32) -> AggregationUpdateJob {
        AggregationUpdateJob::InnerOfUpperLostFollowers {
            upper_id: id(upper),
            lost_follower_ids: smallvec![id(follower)],
        }
    }

    pub(super) fn balance(upper: u32, follower: u32) -> AggregationUpdateJob {
        AggregationUpdateJob::BalanceEdge {
            upper_id: id(upper),
            task_id: id(follower),
        }
    }

    /// Asserts that no edge is left and verifies the whole graph.
    fn assert_no_edges(tt: &TurboTasks<TurboTasksBackend>, tasks: &[u32]) {
        for &task in tasks {
            assert_eq!(followers(tt, task), vec![], "followers of {task}");
            assert_eq!(uppers(tt, task), vec![], "uppers of {task}");
        }
        tt.backend().verify_aggregation_edges();
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn removal_before_addition_of_follower_edge() {
        let tt = setup(&[(1, UPPER), (2, FOLLOWER)]);
        run(&tt, [remove(1, 2)]);
        assert_eq!(followers(&tt, 1), vec![(id(2), -1)]);
        run(&tt, [add(1, 2)]);
        assert_no_edges(&tt, &[1, 2]);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn removal_before_addition_of_inner_edge() {
        let tt = setup(&[(1, UPPER), (2, INNER)]);
        run(&tt, [remove(1, 2)]);
        // Debt is always recorded on the follower side.
        assert_eq!(followers(&tt, 1), vec![(id(2), -1)]);
        assert_eq!(uppers(&tt, 2), vec![]);
        // The addition pays the debt instead of adding an inner edge, so the data of the inner task
        // is never aggregated.
        run(&tt, [add(1, 2)]);
        assert_eq!(aggregated(&tt, 1), 0);
        assert_no_edges(&tt, &[1, 2]);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn removal_before_addition_with_multiple_uppers() {
        let tt = setup(&[(1, UPPER), (2, UPPER), (3, INNER)]);
        run(
            &tt,
            [AggregationUpdateJob::InnerOfUppersLostFollower {
                upper_ids: smallvec![id(1), id(2)],
                lost_follower_id: id(3),
            }],
        );
        assert_eq!(followers(&tt, 1), vec![(id(3), -1)]);
        assert_eq!(followers(&tt, 2), vec![(id(3), -1)]);
        run(
            &tt,
            [AggregationUpdateJob::InnerOfUppersHasNewFollower {
                upper_ids: smallvec![id(1), id(2)],
                new_follower_id: id(3),
            }],
        );
        assert_eq!(aggregated(&tt, 1), 0);
        assert_eq!(aggregated(&tt, 2), 0);
        assert_no_edges(&tt, &[1, 2, 3]);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn removal_before_addition_with_multiple_followers() {
        let tt = setup(&[(1, UPPER), (2, INNER), (3, FOLLOWER)]);
        run(
            &tt,
            [AggregationUpdateJob::InnerOfUpperLostFollowers {
                upper_id: id(1),
                lost_follower_ids: smallvec![id(2), id(3)],
            }],
        );
        assert_eq!(followers(&tt, 1), vec![(id(2), -1), (id(3), -1)]);
        run(
            &tt,
            [AggregationUpdateJob::InnerOfUpperHasNewFollowers {
                upper_id: id(1),
                new_follower_ids: smallvec![id(2), id(3)],
            }],
        );
        assert_eq!(aggregated(&tt, 1), 0);
        assert_no_edges(&tt, &[1, 2, 3]);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn removal_before_addition_with_multiple_uppers_and_followers() {
        let tt = setup(&[(1, UPPER), (2, UPPER), (3, INNER), (4, FOLLOWER)]);
        run(
            &tt,
            [InnerOfUppersLostFollowersJob {
                upper_ids: smallvec![id(1), id(2)],
                lost_follower_ids: smallvec![id(3), id(4)],
            }
            .into()],
        );
        assert_eq!(followers(&tt, 1), vec![(id(3), -1), (id(4), -1)]);
        assert_eq!(followers(&tt, 2), vec![(id(3), -1), (id(4), -1)]);
        run(
            &tt,
            [super::InnerOfUppersHasNewFollowersJob {
                upper_ids: smallvec![id(1), id(2)],
                new_follower_ids: smallvec![id(3), id(4)],
            }
            .into()],
        );
        assert_no_edges(&tt, &[1, 2, 3, 4]);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn ordered_addition_and_removal() {
        let tt = setup(&[(1, UPPER), (2, INNER), (3, FOLLOWER)]);
        run(&tt, [add(1, 2), add(1, 3)]);
        assert_eq!(uppers(&tt, 2), vec![(id(1), 1)]);
        assert_eq!(followers(&tt, 1), vec![(id(3), 1)]);
        assert_eq!(aggregated(&tt, 1), 1);
        tt.backend().verify_aggregation_edges();
        run(&tt, [remove(1, 2), remove(1, 3)]);
        assert_eq!(aggregated(&tt, 1), 0);
        assert_no_edges(&tt, &[1, 2, 3]);
    }

    /// Only disappearance notifications, excluding the independent data-update jobs.
    fn queued_lost_ids(queue: &AggregationUpdateQueue) -> Vec<TaskId> {
        queue
            .removal_jobs
            .iter()
            .flat_map(|item| match &item.job {
                AggregationUpdateJob::InnerOfUppersLostFollowers(job) => {
                    job.lost_follower_ids.to_vec()
                }
                AggregationUpdateJob::InnerOfUpperLostFollowers {
                    lost_follower_ids, ..
                } => lost_follower_ids.to_vec(),
                AggregationUpdateJob::InnerOfUppersLostFollower {
                    lost_follower_id, ..
                } => vec![*lost_follower_id],
                _ => Vec::new(),
            })
            .collect()
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn follower_removal_emits_swap_order_and_propagates() {
        // One Option input, the last linear-map size, and the first larger map size. Exact batch
        // order intentionally changes, but every vanished edge must still reach the ancestor.
        for count in [1, 32, 33] {
            let mut tasks = vec![(1, UPPER), (2, ROOT)];
            tasks.extend((3..3 + count).map(|task| (task, FOLLOWER)));
            let tt = setup(&tasks);
            run(&tt, [add(2, 1)]);
            run(&tt, (3..3 + count).map(|task| add(1, task)));
            assert_eq!(aggregated(&tt, 2), 1 + count as i32);
            {
                let mut ctx = ExecuteContext::new(&tt);
                let mut queue = AggregationUpdateQueue::new_without_optimizations();
                if count == 1 {
                    queue.inner_of_upper_lost_follower(&mut ctx, id(3), id(1));
                } else {
                    queue.inner_of_upper_lost_followers(
                        &mut ctx,
                        (3..3 + count).map(id).collect(),
                        id(1),
                    );
                }
                let expected: Vec<_> = std::iter::once(id(3))
                    .chain((4..3 + count).rev().map(id))
                    .collect();
                assert_eq!(queued_lost_ids(&queue), expected, "{count} followers");
                assert_eq!(queue.removal_jobs.len(), 1);
                queue.execute(&mut ctx);
            }
            assert!(followers(&tt, 1).is_empty());
            assert_eq!(aggregated(&tt, 2), 1);
            for task in 3..3 + count {
                assert!(uppers(&tt, task).is_empty());
            }
            run(&tt, [remove(2, 1)]);
            assert_eq!(aggregated(&tt, 2), 0);
            assert_no_edges(
                &tt,
                &tasks.iter().map(|&(task, _)| task).collect::<Vec<_>>(),
            );
            tt.stop_and_wait().await;
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn follower_removal_keeps_retained_references_and_ancestor_data() {
        let tt = setup(&[(1, UPPER), (2, ROOT), (3, FOLLOWER), (4, FOLLOWER)]);
        run(&tt, [add(2, 1), add_count(1, 3, 2), add_count(1, 4, 2)]);
        assert_eq!(aggregated(&tt, 2), 3);
        {
            let mut ctx = ExecuteContext::new(&tt);
            let mut queue = AggregationUpdateQueue::new_without_optimizations();
            queue.inner_of_upper_lost_followers(&mut ctx, smallvec![id(3), id(4)], id(1));
            assert!(queue.is_empty(), "2→1 must not emit disappearance effects");
        }
        assert_eq!(followers(&tt, 1), vec![(id(3), 1), (id(4), 1)]);
        assert_eq!(uppers(&tt, 3), vec![(id(2), 1)]);
        assert_eq!(uppers(&tt, 4), vec![(id(2), 1)]);
        assert_eq!(aggregated(&tt, 2), 3);
        tt.backend().verify_aggregation_edges();
        run(&tt, [remove(1, 3), remove(1, 4), remove(2, 1)]);
        assert_eq!(aggregated(&tt, 2), 0);
        assert_no_edges(&tt, &[1, 2, 3, 4]);
        tt.stop_and_wait().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn follower_removal_preserves_duplicate_multiplicity_and_mixed_debt() {
        let tt = setup(&[
            (1, UPPER),
            (2, ROOT),
            (3, FOLLOWER),
            (4, FOLLOWER),
            (5, FOLLOWER),
            (6, INNER),
        ]);
        run(
            &tt,
            [
                add(2, 1),
                add_count(1, 3, 2),
                add(1, 4),
                add(1, 6),
                remove(1, 5),
            ],
        );
        assert_eq!(aggregated(&tt, 1), 1);
        assert_eq!(aggregated(&tt, 2), 4);
        {
            let mut ctx = ExecuteContext::new(&tt);
            let mut queue = AggregationUpdateQueue::new_without_optimizations();
            queue.inner_of_upper_lost_followers(
                &mut ctx,
                smallvec![id(3), id(4), id(3), id(5), id(6), id(5)],
                id(1),
            );
            let mut vanished = queued_lost_ids(&queue);
            vanished.sort_unstable();
            assert_eq!(vanished, vec![id(3), id(4)], "one effect per positive edge");
            queue.execute(&mut ctx);
        }
        assert_eq!(followers(&tt, 1), vec![(id(5), -3)]);
        assert_eq!(aggregated(&tt, 1), 0);
        assert_eq!(aggregated(&tt, 2), 1);
        assert!(uppers(&tt, 3).is_empty());
        assert!(uppers(&tt, 4).is_empty());
        assert!(uppers(&tt, 6).is_empty());
        // The three late matching additions pay pure debt without changing the ancestor's data.
        run(&tt, [add_count(1, 5, 3)]);
        assert!(followers(&tt, 1).is_empty());
        assert_eq!(aggregated(&tt, 2), 1);
        run(&tt, [remove(2, 1)]);
        assert_eq!(aggregated(&tt, 2), 0);
        assert_no_edges(&tt, &[1, 2, 3, 4, 5, 6]);
        tt.stop_and_wait().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn batched_addition_and_removal() {
        let tt = setup(&[
            (1, UPPER),
            (2, ROOT),
            (3, INNER),
            (4, FOLLOWER),
            (5, FOLLOWER),
        ]);
        // Task 2 is a root upper of task 1, so it aggregates the followers of task 1 too.
        run(&tt, [add(2, 1)]);
        run(
            &tt,
            [AggregationUpdateJob::InnerOfUpperHasNewFollowers {
                upper_id: id(1),
                new_follower_ids: smallvec![id(3), id(4), id(5)],
            }],
        );
        assert_eq!(uppers(&tt, 3), vec![(id(1), 1)]);
        assert_eq!(followers(&tt, 1), vec![(id(4), 1), (id(5), 1)]);
        assert_eq!(uppers(&tt, 4), vec![(id(2), 1)]);
        assert_eq!(aggregated(&tt, 1), 1);
        // tasks 1, 3, 4 and 5
        assert_eq!(aggregated(&tt, 2), 4);
        tt.backend().verify_aggregation_edges();
        run(
            &tt,
            [AggregationUpdateJob::InnerOfUpperLostFollowers {
                upper_id: id(1),
                lost_follower_ids: smallvec![id(3), id(4), id(5)],
            }],
        );
        assert_eq!(aggregated(&tt, 1), 0);
        assert_eq!(aggregated(&tt, 2), 1);
        run(&tt, [remove(2, 1)]);
        assert_eq!(aggregated(&tt, 2), 0);
        assert_no_edges(&tt, &[1, 2, 3, 4, 5]);
    }

    /// Debt is netted against a larger inner count, which keeps the inner edge.
    #[tokio::test(flavor = "multi_thread")]
    async fn netting_keeps_larger_inner_edge() {
        let tt = setup(&[(1, UPPER), (2, INNER)]);
        run(&tt, [add_count(1, 2, 2)]);
        assert_eq!(uppers(&tt, 2), vec![(id(1), 2)]);
        {
            let mut ctx = ExecuteContext::new(&tt);
            let mut queue = AggregationUpdateQueue::new_without_optimizations();
            // Removal steps 2 and 3, as if step 1 ran before the addition.
            queue.remove_follower_edges(&mut ctx, id(1), Some(id(2)));
            queue.execute(&mut ctx);
        }
        assert_eq!(uppers(&tt, 2), vec![(id(1), 1)]);
        assert_eq!(followers(&tt, 1), vec![]);
        assert_eq!(aggregated(&tt, 1), 1);
        tt.backend().verify_aggregation_edges();
        run(&tt, [remove(1, 2)]);
        assert_eq!(aggregated(&tt, 1), 0);
        assert_no_edges(&tt, &[1, 2]);
    }

    /// An addition that finds debt pays it on the follower side right away, without adding an
    /// inner edge (which would then need balancing). Checked directly after the addition, before
    /// any follow-up job runs, for each of the addition handlers.
    #[tokio::test(flavor = "multi_thread")]
    async fn debt_is_paid_without_inner_edge() {
        let tt = setup(&[(1, UPPER), (2, UPPER), (3, INNER), (4, INNER)]);
        run(
            &tt,
            [
                remove(1, 3),
                remove(1, 3),
                remove(1, 3),
                remove(2, 3),
                remove(1, 4),
            ],
        );
        let mut ctx = ExecuteContext::new(&tt);
        let mut queue = AggregationUpdateQueue::new_without_optimizations();
        let assert_paid = |queue: &AggregationUpdateQueue| {
            assert!(queue.is_empty(), "paying debt must not need follow-up jobs");
            assert_eq!(uppers(&tt, 3), vec![]);
            assert_eq!(uppers(&tt, 4), vec![]);
            assert_eq!(aggregated(&tt, 1), 0);
            assert_eq!(aggregated(&tt, 2), 0);
        };

        queue.inner_of_upper_has_new_follower(&mut ctx, id(3), id(1), 1);
        assert_paid(&queue);
        assert_eq!(followers(&tt, 1), vec![(id(3), -2), (id(4), -1)]);

        let upper_ids: SmallVec<[TaskId; 2]> = smallvec![id(1), id(2)];
        queue.inner_of_uppers_has_new_follower(&mut ctx, id(3), upper_ids);
        assert_paid(&queue);
        assert_eq!(followers(&tt, 1), vec![(id(3), -1), (id(4), -1)]);
        assert_eq!(followers(&tt, 2), vec![]);

        let follower_ids: SmallVec<[TaskId; 2]> = smallvec![id(3), id(4)];
        queue.inner_of_upper_has_new_followers(&mut ctx, follower_ids, id(1));
        assert_paid(&queue);
        drop(ctx);
        assert_no_edges(&tt, &[1, 2, 3, 4]);
    }

    /// The addition added an inner edge after the removal checked the inner side, but before the
    /// removal recorded debt. The removal sees the inner edge when it checks again and nets both.
    #[tokio::test(flavor = "multi_thread")]
    async fn debt_recorded_after_concurrent_inner_addition() {
        let tt = setup(&[(1, UPPER), (2, INNER)]);
        run(&tt, [add(1, 2)]);
        assert_eq!(uppers(&tt, 2), vec![(id(1), 1)]);
        assert_eq!(aggregated(&tt, 1), 1);
        // Removal steps 2 and 3, as if step 1 ran before the addition.
        {
            let mut ctx = ExecuteContext::new(&tt);
            let mut queue = AggregationUpdateQueue::new_without_optimizations();
            queue.remove_follower_edges(&mut ctx, id(1), Some(id(2)));
            assert_eq!(followers(&tt, 1), vec![(id(2), -1)]);
            assert!(!queue.is_empty(), "the removal must push a BalanceEdge");
            queue.execute(&mut ctx);
        }
        assert_eq!(aggregated(&tt, 1), 0);
        assert_no_edges(&tt, &[1, 2]);
    }

    // These tests spawn the native test executable, which miri and wasm cannot do.
    #[cfg(all(not(miri), not(target_family = "wasm"), any(unix, windows)))]
    #[tokio::test(flavor = "multi_thread")]
    async fn drain_panic_is_fatal() {
        use std::{
            panic::{AssertUnwindSafe, catch_unwind},
            process::Command,
        };

        const CHILD: &str = "TURBO_TASKS_TEST_AGGREGATION_DRAIN";
        const PANIC: &str = "injected aggregation drain panic after debt write";
        const CONTAINED: i32 = 86;
        if let Ok(mode) = std::env::var(CHILD) {
            if mode == "abort" {
                std::process::abort();
            }
            let (entry, panic) = mode.split_once('/').unwrap();
            let panic = panic == "panic";
            let tt = setup(&[(1, UPPER), (2, INNER), (3, INNER)]);
            let mut ctx = ExecuteContext::new(&tt);
            let mut queue = AggregationUpdateQueue::new_without_optimizations();
            queue.extend([add(1, 2), add(1, 3)]);
            queue.before_inner_write = Some(Box::new(move |ctx| {
                // A second queue writes debt while this drain is in flight. Keeping the removal
                // separate also exercises the GC drain on layers that defer removal jobs.
                let mut removal = AggregationUpdateQueue::new_without_optimizations();
                removal.push(remove(1, 3));
                removal.execute(ctx);
                assert_eq!(
                    ctx.task(id(1), TaskDataCategory::Meta)
                        .get_followers(&id(3)),
                    Some(&-1)
                );
                if panic {
                    panic!("{PANIC}");
                }
            }));
            let result = catch_unwind(AssertUnwindSafe(|| match entry {
                "execute" => queue.execute(&mut ctx),
                "gc" => assert!(queue.execute_until_rebalance(&mut ctx).is_empty()),
                #[cfg(feature = "trace_aggregation_update_stats")]
                "stats" => {
                    queue.execute_with_stats(&mut ctx);
                }
                _ => panic!("unknown drain entry {entry}"),
            }));
            if result.is_err() {
                std::process::exit(CONTAINED);
            }
            assert!(queue.before_inner_write.is_none());
            assert!(queue.is_empty());
            drop(ctx);
            assert!(followers(&tt, 1).is_empty());
            assert_eq!(uppers(&tt, 2), vec![(id(1), 1)]);
            assert!(uppers(&tt, 3).is_empty());
            assert_eq!(aggregated(&tt, 1), 1);
            tt.backend().verify_aggregation_edges();
            tt.stop_and_wait().await;
            return;
        }

        let spawn = |mode: &str| {
            Command::new(std::env::current_exe().unwrap())
                .args([
                    "--exact",
                    "backend::operation::aggregation_update::follower_debt_tests::drain_panic_is_fatal",
                    "--nocapture",
                ])
                .env(CHILD, mode)
                .output()
                .unwrap()
        };
        #[cfg(windows)]
        let abort_status = spawn("abort").status;
        for entry in [
            "execute",
            "gc",
            #[cfg(feature = "trace_aggregation_update_stats")]
            "stats",
        ] {
            let control = spawn(&format!("{entry}/control"));
            assert!(control.status.success(), "{entry}: {control:?}");
            let failed = spawn(&format!("{entry}/panic"));
            assert!(
                String::from_utf8_lossy(&failed.stderr).contains(PANIC),
                "{entry}: failed before reaching injection: {failed:?}"
            );
            assert_ne!(failed.status.code(), Some(CONTAINED), "{entry}: {failed:?}");
            #[cfg(unix)]
            {
                use std::os::unix::process::ExitStatusExt;
                assert_eq!(failed.status.signal(), Some(6), "{entry}: {failed:?}");
            }
            // Compare with this runtime's process::abort status, not just any nonzero exit.
            #[cfg(windows)]
            {
                assert!(!abort_status.success());
                assert_eq!(failed.status, abort_status, "{entry}: {failed:?}");
            }
        }
    }

    #[derive(Clone, Copy)]
    enum AddShape {
        Single,
        Uppers,
        Followers,
    }

    impl AddShape {
        fn edges(self) -> Vec<(u32, u32)> {
            match self {
                Self::Single => vec![(1, 3)],
                Self::Uppers => vec![(1, 3), (2, 3)],
                Self::Followers => vec![(1, 3), (1, 4)],
            }
        }

        fn apply(self, queue: &mut AggregationUpdateQueue, ctx: &mut ExecuteContext<'_>) {
            match self {
                Self::Single => queue.inner_of_upper_has_new_follower(ctx, id(3), id(1), 1),
                Self::Uppers => queue.inner_of_uppers_has_new_follower::<TaskId, 2>(
                    ctx,
                    id(3),
                    smallvec![id(1), id(2)],
                ),
                Self::Followers => queue.inner_of_upper_has_new_followers::<TaskId, 2>(
                    ctx,
                    smallvec![id(3), id(4)],
                    id(1),
                ),
            }
        }
    }

    /// Forces the lost-wakeup ordering through a real handler, not the postcheck helper:
    /// add precheck -> complete removal (including its recheck) -> inner write -> add postcheck.
    /// The one-shot callback runs without task guards, as another queue could at that boundary.
    fn addition_after_concurrent_debt(shape: AddShape, emit: bool) {
        let tt = setup_with_data(&[(1, UPPER), (2, UPPER), (3, INNER), (4, INNER)], emit);
        let edges = shape.edges();
        let mut ctx = ExecuteContext::new(&tt);
        let mut queue = AggregationUpdateQueue::new_without_optimizations();
        queue.before_inner_write = Some(Box::new(move |ctx| {
            let mut removal = AggregationUpdateQueue::new_without_optimizations();
            for &(upper, follower) in &edges {
                assert_eq!(
                    ctx.task(id(follower), TaskDataCategory::Meta).upper_len(),
                    0
                );
                removal.push(remove(upper, follower));
            }
            removal.execute(ctx);
            assert!(
                removal.is_empty(),
                "the removal has already finished its recheck"
            );
            for &(upper, follower) in &edges {
                assert_eq!(
                    ctx.task(id(upper), TaskDataCategory::Meta)
                        .get_followers(&id(follower)),
                    Some(&-1)
                );
            }
        }));
        shape.apply(&mut queue, &mut ctx);
        assert!(
            queue.before_inner_write.is_none(),
            "the actual handler must reach the hook"
        );
        assert!(
            !queue.balance_queue.is_empty(),
            "the actual addition must schedule balancing"
        );
        queue.execute(&mut ctx);
        drop(ctx);
        assert_eq!(aggregated(&tt, 1), 0);
        assert_eq!(aggregated(&tt, 2), 0);
        assert_no_edges(&tt, &[1, 2, 3, 4]);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn single_inner_addition_after_concurrent_debt() {
        for emit in [false, true] {
            addition_after_concurrent_debt(AddShape::Single, emit);
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn multi_upper_inner_addition_after_concurrent_debt() {
        for emit in [false, true] {
            addition_after_concurrent_debt(AddShape::Uppers, emit);
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn multi_follower_inner_addition_after_concurrent_debt() {
        for emit in [false, true] {
            addition_after_concurrent_debt(AddShape::Followers, emit);
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn partial_debt_payment() {
        let tt = setup(&[(1, UPPER), (2, INNER)]);
        run(&tt, [remove(1, 2), remove(1, 2)]);
        assert_eq!(followers(&tt, 1), vec![(id(2), -2)]);
        run(&tt, [add_count(1, 2, 1)]);
        assert_eq!(followers(&tt, 1), vec![(id(2), -1)]);
        assert_eq!(aggregated(&tt, 1), 0);
        // Adding more than the debt makes the edge appear. It's added on the follower side and
        // moved to the inner side by balancing.
        run(&tt, [add_count(1, 2, 2)]);
        assert_eq!(followers(&tt, 1), vec![]);
        assert_eq!(uppers(&tt, 2), vec![(id(1), 1)]);
        assert_eq!(aggregated(&tt, 1), 1);
        tt.backend().verify_aggregation_edges();
        run(&tt, [remove(1, 2)]);
        assert_eq!(aggregated(&tt, 1), 0);
        assert_no_edges(&tt, &[1, 2]);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn balancing_keeps_debt_on_the_follower_side() {
        let tt = setup(&[(1, UPPER), (2, INNER), (3, FOLLOWER)]);
        run(
            &tt,
            [remove(1, 2), remove(1, 3), balance(1, 2), balance(1, 3)],
        );
        assert_eq!(followers(&tt, 1), vec![(id(2), -1), (id(3), -1)]);
        assert_eq!(uppers(&tt, 2), vec![]);
        assert_eq!(uppers(&tt, 3), vec![]);
        run(&tt, [add(1, 2), add(1, 3)]);
        assert_no_edges(&tt, &[1, 2, 3]);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn optimization_thresholds_keep_single_and_batch_distinct() {
        let tt = setup(&[(1, UPPER)]);
        {
            let mut ctx = ExecuteContext::new(&tt);
            let mut task = ctx.task(id(1), TaskDataCategory::Meta);
            for (before, after, single, batch) in [
                (0, 0, false, false),
                (0, 1, true, false),
                (1, 2, true, true),
                (2, 3, false, true),
                (3, 4, true, false),
                (4, 3, false, false),
                (5, 4, true, true),
                (8, 7, false, false),
                (9, 8, true, true),
                (31, 32, true, false),
                (32, 33, false, true),
                (33, 32, true, true),
            ] {
                let mut queue = AggregationUpdateQueue::new();
                queue.maybe_optimize_task(after, &mut task);
                assert_eq!(queue.optimize_queue.len(), usize::from(single), "{after}");
                assert!(!task.optimization_pending());
                let mut queue = AggregationUpdateQueue::new();
                queue.maybe_optimize_task_after_batch(before, after, &mut task);
                assert_eq!(
                    queue.optimize_queue.len(),
                    usize::from(batch),
                    "{before}->{after}"
                );
                assert!(!task.optimization_pending());

                // Preserve the existing fallback when the optimization budget is disabled.
                let mut queue = AggregationUpdateQueue::new_without_optimizations();
                queue.maybe_optimize_task(after, &mut task);
                assert!(queue.optimize_queue.is_empty());
                assert_eq!(task.optimization_pending(), single);
                task.set_optimization_pending(false);
                queue.maybe_optimize_task_after_batch(before, after, &mut task);
                assert!(queue.optimize_queue.is_empty());
                assert_eq!(task.optimization_pending(), batch);
                task.set_optimization_pending(false);
            }
        }
        tt.stop_and_wait().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn optimization_counts_raw_debt_entries_not_semantic_followers() {
        let tt = setup(&[
            (1, UPPER),
            (2, FOLLOWER),
            (3, FOLLOWER),
            (4, FOLLOWER),
            (5, FOLLOWER),
        ]);
        {
            let mut ctx = ExecuteContext::new(&tt);
            {
                let mut upper = ctx.task(id(1), TaskDataCategory::Meta);
                for follower in 2..5 {
                    upper.update_followers(id(follower), |_| Some(-1));
                }
                assert_eq!(upper.followers_len(), 3);
                assert_eq!(super::iter_positive_followers(&upper).count(), 0);
            }
            let mut queue = AggregationUpdateQueue::new();
            queue.inner_of_upper_has_new_follower(&mut ctx, id(5), id(1), 1);
            let mut upper = ctx.task(id(1), TaskDataCategory::Meta);
            assert_eq!(upper.followers_len(), 4);
            assert_eq!(super::get_followers(&upper).as_slice(), &[id(5)]);
            assert_eq!(queue.optimize_queue.len(), 1);
            assert!(!upper.optimization_pending());
            // This isolated heuristic test does not drain its optimization job. Restore the
            // synthetic entries, rather than leaving unmatched debt for stop-time verification.
            for follower in 2..=5 {
                upper.remove_followers(&id(follower));
            }
        }
        tt.stop_and_wait().await;
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn root_upper_with_root_follower() {
        let tt = setup(&[(1, ROOT), (2, ROOT)]);
        run(&tt, [add(1, 2), balance(1, 2)]);
        assert_eq!(uppers(&tt, 2), vec![(id(1), 1)]);
        assert_eq!(followers(&tt, 1), vec![]);
        tt.backend().verify_aggregation_edges();
        // Debt of a root edge is paid as well. Separate queues, so the removals really overtake
        // the addition (in one queue, removals wait for additions).
        run(&tt, [remove(1, 2), remove(1, 2)]);
        assert_eq!(followers(&tt, 1), vec![(id(2), -1)]);
        run(&tt, [add(1, 2)]);
        assert_eq!(aggregated(&tt, 1), 0);
        assert_no_edges(&tt, &[1, 2]);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn paid_debt_notes_collectible_upper() {
        let tt = setup(&[(1, UPPER), (2, FOLLOWER)]);
        run(&tt, [remove(1, 2)]);
        let noted = RefCell::new(Vec::new());
        let collector = |task_id: TaskId| noted.borrow_mut().push(task_id);
        {
            let mut ctx = ExecuteContext::new_with_gc_collectible_for_testing(&tt, &collector);
            let mut queue = AggregationUpdateQueue::new_without_optimizations();
            queue.push(add(1, 2));
            queue.execute(&mut ctx);
        }
        assert_eq!(followers(&tt, 1), vec![]);
        assert!(
            noted.borrow().contains(&id(1)),
            "the upper must be noted as maybe collectible, noted: {:?}",
            noted.borrow()
        );
    }

    /// Give fixtures output and session-clean dirty state so active traversal observes data without
    /// scheduling synthetic task IDs. Seeding before edges exist avoids missing propagation jobs.
    fn seed_effects(tt: &TurboTasks<TurboTasksBackend>, dirty_tasks: &[u32], active_tasks: &[u32]) {
        let mut ctx = ExecuteContext::new(tt);
        for &task_id in dirty_tasks {
            let mut task = ctx.task(id(task_id), TaskDataCategory::All);
            task.set_output(OutputValue::Cell(collectible().cell));
            assert!(
                task.update_dirty_state(Some(Dirtyness::SessionDependent))
                    .is_none()
            );
            assert_eq!(task.dirty_state(), (true, true));
        }
        for &task_id in active_tasks {
            let mut task = ctx.task(id(task_id), TaskDataCategory::All);
            task.set_output(OutputValue::Cell(collectible().cell));
            task.add_active_count(id(task_id), 2);
        }
        assert!(ctx.should_track_activeness());
    }

    /// (dirty containers, current-session-clean containers, active counter).
    fn effects(tt: &TurboTasks<TurboTasksBackend>, task_id: u32) -> (i32, i32, i32) {
        let mut ctx = ExecuteContext::new(tt);
        let task = ctx.task(id(task_id), TaskDataCategory::Meta);
        (
            task.get_aggregated_dirty_container_count()
                .copied()
                .unwrap_or_default(),
            task.get_aggregated_current_session_clean_container_count()
                .copied()
                .unwrap_or_default(),
            task.active_count(),
        )
    }

    fn propagation_fixture(follower_number: u32) -> Arc<TurboTasks<TurboTasksBackend>> {
        let tt = setup(&[
            (1, UPPER),
            (2, UPPER),
            (3, follower_number),
            (4, follower_number),
            (9, ROOT),
        ]);
        seed_effects(&tt, &[3, 4], &[1, 2]);
        run(&tt, [add(9, 1), add(9, 2)]);
        tt
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn debt_payment_has_no_dirty_or_active_effects() {
        for shape in [AddShape::Single, AddShape::Uppers, AddShape::Followers] {
            for number in [INNER, FOLLOWER] {
                let tt = propagation_fixture(number);
                let before: Vec<_> = [1, 2, 3, 4, 9].map(|task| effects(&tt, task)).to_vec();
                let edges = shape.edges();
                run(&tt, edges.iter().map(|&(u, f)| remove(u, f)));
                assert_eq!(
                    [1, 2, 3, 4, 9].map(|task| effects(&tt, task)).to_vec(),
                    before
                );
                {
                    let mut ctx = ExecuteContext::new(&tt);
                    let mut queue = AggregationUpdateQueue::new_without_optimizations();
                    shape.apply(&mut queue, &mut ctx);
                    assert!(
                        queue.is_empty(),
                        "pure debt payment must not propagate anything"
                    );
                }
                assert_eq!(
                    [1, 2, 3, 4, 9].map(|task| effects(&tt, task)).to_vec(),
                    before
                );
                assert_eq!(aggregated(&tt, 9), 2);
                assert_eq!(uppers(&tt, 3), vec![]);
                assert_eq!(uppers(&tt, 4), vec![]);
                assert_eq!(followers(&tt, 1), vec![]);
                assert_eq!(followers(&tt, 2), vec![]);
                tt.backend().verify_aggregation_edges();
            }
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn overpaying_debt_propagates_one_appearance() {
        for shape in [AddShape::Single, AddShape::Uppers, AddShape::Followers] {
            let tt = propagation_fixture(FOLLOWER);
            let edges = shape.edges();
            run(&tt, edges.iter().map(|&(u, f)| remove(u, f)));
            // First addition pays debt, second creates exactly one real edge per pair.
            for _ in 0..2 {
                let mut ctx = ExecuteContext::new(&tt);
                let mut queue = AggregationUpdateQueue::new_without_optimizations();
                shape.apply(&mut queue, &mut ctx);
                queue.execute(&mut ctx);
            }
            let copies_of_three = edges.iter().filter(|&&(_, f)| f == 3).count() as i32;
            let copies_of_four = edges.iter().filter(|&&(_, f)| f == 4).count() as i32;
            assert_eq!(effects(&tt, 3).2, copies_of_three);
            assert_eq!(effects(&tt, 4).2, copies_of_four);
            // Ancestor multiplicity matches paths, but its dirty-container totals count presence.
            assert_eq!(uppers(&tt, 3), vec![(id(9), copies_of_three as u32)]);
            if copies_of_four > 0 {
                assert_eq!(uppers(&tt, 4), vec![(id(9), copies_of_four as u32)]);
            }
            let unique_followers = i32::from(copies_of_three > 0) + i32::from(copies_of_four > 0);
            assert_eq!(effects(&tt, 9), (unique_followers, unique_followers, 0));
            assert_eq!(aggregated(&tt, 9), 2 + unique_followers);
            // A second real reference does not repeat active/data appearance effects.
            run(&tt, edges.iter().map(|&(u, f)| add(u, f)));
            assert_eq!(effects(&tt, 3).2, copies_of_three);
            assert_eq!(effects(&tt, 4).2, copies_of_four);
            run(
                &tt,
                edges
                    .iter()
                    .flat_map(|&(u, f)| [remove(u, f), remove(u, f)]),
            );
            assert_eq!(effects(&tt, 3).2, 0);
            assert_eq!(effects(&tt, 4).2, 0);
            assert_eq!(effects(&tt, 9), (0, 0, 0));
            assert_eq!(aggregated(&tt, 9), 2);
            tt.backend().verify_aggregation_edges();
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn split_cancellation_reverses_dirty_snapshot_once() {
        for shape in [AddShape::Single, AddShape::Uppers, AddShape::Followers] {
            let tt = propagation_fixture(INNER);
            let mut ctx = ExecuteContext::new(&tt);
            let mut queue = AggregationUpdateQueue::new_without_optimizations();
            shape.apply(&mut queue, &mut ctx);
            queue.execute(&mut ctx);
            let edges = shape.edges();
            for &(upper, follower) in &edges {
                // A removal already missed the inner edge before the addition. Now its debt and
                // recheck must undo both dirty and current-session-clean contributions once.
                queue.remove_follower_edges(&mut ctx, id(upper), Some(id(follower)));
            }
            queue.execute(&mut ctx);
            drop(ctx);
            for upper in [1, 2] {
                assert_eq!(effects(&tt, upper), (0, 0, 2));
                assert_eq!(aggregated(&tt, upper), 0);
                assert!(followers(&tt, upper).is_empty());
            }
            assert_eq!(effects(&tt, 9), (0, 0, 0));
            assert_eq!(aggregated(&tt, 9), 2);
            for follower in [3, 4] {
                assert_eq!(effects(&tt, follower).2, 0);
                assert!(uppers(&tt, follower).is_empty());
            }
            tt.backend().verify_aggregation_edges();
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn leaf_promotion_preserves_data_and_active_counts() {
        let tt = setup(&[(1, UPPER), (2, INNER), (3, FOLLOWER), (4, 5), (9, ROOT)]);
        seed_effects(&tt, &[2, 3, 4], &[1]);
        {
            let mut ctx = ExecuteContext::new(&tt);
            ctx.task(id(2), TaskDataCategory::Meta)
                .extend_children([id(3), id(4)]);
        }
        run(&tt, [add(9, 1), add(1, 2)]);
        assert!(
            followers(&tt, 2).is_empty(),
            "a leaf has no raw follower entries"
        );
        // Promotion nests task 4's dirty container under task 2, so task 1's raw container count
        // changes from two to one. Its dirty/clean presence and the root's state stay unchanged.
        assert_eq!(effects(&tt, 1), (2, 2, 2));
        let before: Vec<_> = [3, 4, 9].map(|task| effects(&tt, task)).to_vec();
        let collectibles_before = (aggregated(&tt, 1), aggregated(&tt, 9));
        run(
            &tt,
            [AggregationUpdateJob::UpdateAggregationNumber {
                task_id: id(2),
                base_aggregation_number: 50,
                distance: None,
            }],
        );
        assert_eq!(followers(&tt, 2), vec![(id(3), 1)]);
        assert_eq!(uppers(&tt, 4), vec![(id(2), 1)]);
        assert_eq!(effects(&tt, 1), (1, 1, 2));
        assert_eq!([3, 4, 9].map(|task| effects(&tt, task)).to_vec(), before);
        assert_eq!(
            (aggregated(&tt, 1), aggregated(&tt, 9)),
            collectibles_before
        );
        tt.backend().verify_aggregation_edges();
    }

    /// Capture must retain even edgeless resident endpoints for non-root placement checks too.
    #[tokio::test(flavor = "multi_thread")]
    async fn verification_keeps_resident_edgeless_endpoints() {
        for (upper_number, valid) in [(ROOT, false), (UPPER, false), (1, true)] {
            let tt = setup(&[(1, upper_number), (2, INNER)]);
            {
                let mut ctx = ExecuteContext::new(&tt);
                update_follower_count(&mut ctx.task(id(1), TaskDataCategory::Meta), id(2), 1);
            }
            let edges = tt.backend().storage.aggregation_edges_for_verification();
            assert_eq!(edges.len(), 2, "both endpoints are restored and resident");
            let violations = super::super::aggregation_edge::verify_aggregation_edges(&edges);
            assert_eq!(violations.is_empty(), valid, "{violations:?}");
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn verification_does_not_invent_unrestored_endpoint_numbers() {
        let tt = setup(&[(1, UPPER)]);
        // Allocate an endpoint slot, but leave metadata unrestored. Its default aggregation number
        // must not be mistaken for a real zero (which would imply the wrong placement).
        drop(tt.backend().storage.access_mut(id(2)));
        {
            let mut ctx = ExecuteContext::new(&tt);
            update_follower_count(&mut ctx.task(id(1), TaskDataCategory::Meta), id(2), 1);
        }
        let edges = tt.backend().storage.aggregation_edges_for_verification();
        assert_eq!(edges.len(), 1);
        assert!(super::super::aggregation_edge::verify_aggregation_edges(&edges).is_empty());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn follower_debt_is_not_a_gc_pin() {
        let tt = setup(&[(1, UPPER), (2, FOLLOWER)]);
        run(&tt, [remove(1, 2)]);
        {
            let mut ctx = ExecuteContext::new(&tt);
            let upper = ctx.task(id(1), TaskDataCategory::Meta);
            assert_eq!(upper.get_followers(&id(2)), Some(&-1));
            assert!(
                upper.is_gc_collectible(),
                "outgoing debt is not an incoming GC reference"
            );
        }
        run(&tt, [add(1, 2)]);
        assert_no_edges(&tt, &[1, 2]);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn debt_is_settled_before_snapshot_admission() {
        let tt = setup_with_storage(
            &[(1, UPPER), (2, INNER)],
            true,
            StorageMode::ReadWriteOnShutdown,
        );
        let mut ctx = ExecuteContext::new(&tt);
        let mut queue = AggregationUpdateQueue::new_without_optimizations();
        queue.push(remove(1, 2));
        queue.execute(&mut ctx);
        assert_eq!(followers(&tt, 1), vec![(id(2), -1)]);
        // A real ExecuteContext owns the operation guard. The nonblocking attempt cannot acquire
        // exclusion, even though the debt-bearing task itself is collectible.
        assert!(tt.backend().snapshot_coord.try_begin_snapshot().is_none());
        queue.push(add(1, 2));
        queue.execute(&mut ctx);
        assert!(tt.backend().snapshot_coord.try_begin_snapshot().is_none());
        drop(ctx);
        let phase = tt
            .backend()
            .snapshot_coord
            .try_begin_snapshot()
            .expect("operation settled");
        tt.backend().verify_aggregation_edges();
        drop(phase);
        assert_no_edges(&tt, &[1, 2]);
    }

    #[tokio::test(flavor = "multi_thread")]
    #[cfg_attr(
        target_family = "wasm",
        ignore = "no unwinding on wasm: std is built panic=abort"
    )]
    #[should_panic(expected = "aggregation edges are inconsistent")]
    async fn verification_detects_debt() {
        let tt = setup(&[(1, UPPER), (2, FOLLOWER)]);
        run(&tt, [remove(1, 2)]);
        tt.backend().verify_aggregation_edges();
    }

    /// The aggregation number of the task that is optimized in the `optimize_*` tests. It is
    /// aggregating, but lower than all of its followers.
    const OPTIMIZED: u32 = 20;
    /// The task that is optimized in the `optimize_*` tests.
    const TASK: u32 = 1;
    /// First id of the followers in the `optimize_*` tests.
    const FIRST_FOLLOWER: u32 = 1000;
    /// Number of followers in the `optimize_*` tests. Large enough that two uppers exceed the
    /// optimization threshold.
    const FOLLOWERS: u32 = 40;

    fn transient_id(id: u32) -> u32 {
        id | turbo_tasks::TRANSIENT_TASK_BIT
    }

    /// Sets up `TASK` with the given uppers `(id, aggregation number)`, `FOLLOWERS` followers
    /// with aggregation number `FOLLOWER` and the given additional followers. A follower count
    /// of `-1` in `extra_followers` is debt. Runs `optimize_task` on `TASK` and returns the
    /// aggregation number it wants to raise `TASK` to, if any. Removes the synthetic edges
    /// afterwards.
    async fn optimize_with(
        uppers: &[(u32, u32)],
        extra_followers: &[(u32, u32, i32)],
    ) -> Option<u32> {
        let followers = (0..FOLLOWERS)
            .map(|i| (FIRST_FOLLOWER + i, FOLLOWER, 1))
            .chain(extra_followers.iter().copied())
            .collect::<Vec<_>>();
        let tasks = std::iter::once((TASK, OPTIMIZED))
            .chain(uppers.iter().copied())
            .chain(followers.iter().map(|&(id, n, _)| (id, n)))
            .collect::<Vec<_>>();
        let tt = setup_with_data(&tasks, false);
        let result = {
            let mut ctx = ExecuteContext::new(&tt);
            {
                let mut task = ctx.task(id(TASK), TaskDataCategory::Meta);
                for &(upper, _) in uppers {
                    assert!(task.update_upper_count(id(upper), 1));
                }
                for &(follower, _, count) in &followers {
                    task.update_followers(id(follower), |_| Some(count));
                }
            }
            let mut queue = AggregationUpdateQueue::new();
            queue.optimize_task(&mut ctx, id(TASK));
            let result = queue
                .aggregation_number_updates
                .get(&id(TASK))
                .map(|update| update.base_aggregation_number);
            // Restore the synthetic edges for stop-time verification and don't execute the
            // queued jobs: this isolates the decision of the heuristic.
            let mut task = ctx.task(id(TASK), TaskDataCategory::Meta);
            for &(upper, _) in uppers {
                task.remove_upper(&id(upper));
            }
            for &(follower, _, _) in &followers {
                task.remove_followers(&id(follower));
            }
            result
        };
        tt.stop_and_wait().await;
        result
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn optimize_raises_with_multiple_non_root_uppers() {
        assert!(optimize_with(&[(2, 300), (3, 301)], &[]).await.is_some());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn optimize_ignores_additional_root_uppers() {
        // Raising the aggregation number can't remove a root upper, so all root uppers are
        // treated as a single upper and no optimization is needed.
        assert_eq!(
            optimize_with(&[(2, ROOT), (3, ROOT), (4, ROOT)], &[]).await,
            None
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn optimize_counts_transient_root_uppers_as_root_uppers() {
        assert_eq!(
            optimize_with(&[(2, ROOT), (transient_id(3), ROOT)], &[]).await,
            None
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn optimize_counts_all_root_uppers_as_one_upper() {
        let mixed = optimize_with(
            &[
                (2, ROOT),
                (3, ROOT),
                (transient_id(4), ROOT),
                (5, 300),
                (6, 301),
            ],
            &[],
        )
        .await;
        // The root uppers count as one upper, so this is like one root and two non-root uppers.
        let equivalent = optimize_with(&[(2, ROOT), (5, 300), (6, 301)], &[]).await;
        assert!(mixed.is_some());
        assert_eq!(mixed, equivalent);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn optimize_ignores_root_followers_when_counting_root_uppers() {
        // Root followers must not be subtracted from the upper count (that would underflow or
        // skip a needed optimization).
        let root_followers = [(2000, ROOT, 1), (2001, ROOT, 1), (2002, ROOT, 1)];
        assert!(
            optimize_with(&[(2, 300), (3, 301)], &root_followers)
                .await
                .is_some()
        );
        // With a single upper there is nothing to optimize, also with many root followers.
        assert_eq!(optimize_with(&[(2, 300)], &root_followers).await, None);
        assert_eq!(optimize_with(&[(2, ROOT)], &root_followers).await, None);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn optimize_with_root_uppers_and_follower_debt() {
        let debt = [(2000, FOLLOWER, -1), (2001, FOLLOWER, -1)];
        assert_eq!(optimize_with(&[(2, ROOT), (3, ROOT)], &debt).await, None);
        assert!(
            optimize_with(&[(2, ROOT), (3, 300), (4, 301)], &debt)
                .await
                .is_some()
        );
    }

    // Replays of races between a task's completion and the removal of one of its inner edges,
    // with the queue handlers. The completion publishes an edge change under the task's lock and
    // propagates it to the uppers it captured later, after releasing the lock. A removal in
    // between can make such an upper look clean while that propagation is still queued, so a
    // strongly consistent read of it could complete with wrong collectibles.
    //
    // The invariant checked: while an upper misses a collectible it should have, it has to block a
    // strongly consistent read.

    /// Marks `task_id` as in progress, as during the completion of its execution.
    fn start_completion(tt: &TurboTasks<TurboTasksBackend>, task_id: u32) {
        let mut ctx = ExecuteContext::new(tt);
        let mut task = ctx.task(id(task_id), TaskDataCategory::All);
        task.set_in_progress(InProgressState::InProgress(Box::new(
            InProgressStateInner {
                stale: false,
                once_task: false,
                marked_as_completed: false,
                done_event: Event::new(|| || "test done_event".to_string()),
                new_children: Default::default(),
            },
        )));
    }

    /// Ends the completion of `task_id` by taking its in-progress state.
    fn end_completion(tt: &TurboTasks<TurboTasksBackend>, task_id: u32) {
        let mut ctx = ExecuteContext::new(tt);
        let mut task = ctx.task(id(task_id), TaskDataCategory::All);
        let Some(InProgressState::InProgress(_)) = task.take_in_progress() else {
            panic!("task {task_id} is not in progress");
        };
    }

    /// Makes `task` dirty in the current session (not session dependent), so it blocks a strongly
    /// consistent read of its uppers.
    fn seed_current_session_dirty(tt: &TurboTasks<TurboTasksBackend>, task_id: u32) {
        let mut ctx = ExecuteContext::new(tt);
        let mut task = ctx.task(id(task_id), TaskDataCategory::All);
        task.set_output(OutputValue::Cell(collectible().cell));
        assert!(
            task.update_dirty_state(Some(Dirtyness::Dirty {
                parent_priority: turbo_tasks::TaskPriority::leaf(),
                #[cfg(feature = "task_dirty_cause")]
                cause: turbo_tasks::TaskDirtyCause::InitialDirty,
            }))
            .is_none()
        );
        assert_eq!(task.dirty_state(), (true, false));
    }

    /// Whether `upper` blocks a strongly consistent read: it or one of its containers is dirty in
    /// the current session.
    fn blocks_strong_read(tt: &TurboTasks<TurboTasksBackend>, upper: u32) -> bool {
        let mut ctx = ExecuteContext::new(tt);
        let task = ctx.task(id(upper), TaskDataCategory::All);
        task.has_dirty_containers() || task.is_dirty().is_some()
    }

    /// Asserts the invariant: if `upper` misses the collectible, it blocks a strong read.
    fn assert_missing_collectible_blocks_strong_read(
        tt: &TurboTasks<TurboTasksBackend>,
        upper: u32,
    ) {
        assert!(
            aggregated(tt, upper) == 1 || blocks_strong_read(tt, upper),
            "upper {upper} misses the collectible but doesn't block a strongly consistent read"
        );
    }

    fn set_children(tt: &TurboTasks<TurboTasksBackend>, parent: u32, children: &[u32]) {
        let mut ctx = ExecuteContext::new(tt);
        ctx.task(id(parent), TaskDataCategory::All)
            .extend_children(children.iter().map(|&c| id(c)));
    }

    /// Runs a queue that was filled earlier, e.g. the rest of a completion's propagation.
    fn run_paused(tt: &TurboTasks<TurboTasksBackend>, mut queue: AggregationUpdateQueue) {
        let mut ctx = ExecuteContext::new(tt);
        queue.execute(&mut ctx);
    }

    /// Runs the next job of a paused queue, e.g. one step of a completion's propagation.
    fn step(tt: &TurboTasks<TurboTasksBackend>, queue: &mut AggregationUpdateQueue) {
        let mut ctx = ExecuteContext::new(tt);
        queue.process(&mut ctx);
    }

    /// Connects `children` to the leaf `parent` like a completion does (`connect_children`), but
    /// returns the queue with the propagation to the uppers, which hasn't run yet. Gives the
    /// children an output first, so they aren't made dirty as new children without output.
    fn publish_children(
        tt: &TurboTasks<TurboTasksBackend>,
        parent: u32,
        children: &[u32],
    ) -> AggregationUpdateQueue {
        publish_children_with(&mut ExecuteContext::new(tt), parent, children)
    }

    /// Like [`publish_children`], in the operation of `ctx`.
    fn publish_children_with(
        ctx: &mut ExecuteContext<'_>,
        parent: u32,
        children: &[u32],
    ) -> AggregationUpdateQueue {
        for &child in children {
            let mut child = ctx.task(id(child), TaskDataCategory::All);
            if !child.has_output() {
                child.set_output(OutputValue::Cell(collectible().cell));
            }
        }
        let parent = ctx.task(id(parent), TaskDataCategory::All);
        super::super::connect_children::connect_children_without_propagation(
            ctx,
            parent,
            children.iter().map(|&c| id(c)).collect(),
        )
    }

    /// The number of pending follower additions published by `task` and of the removals that
    /// wait for them.
    fn pending_counts(tt: &TurboTasks<TurboTasksBackend>, task: u32) -> (usize, usize) {
        let mut ctx = ExecuteContext::new(tt);
        let task = ctx.task(id(task), TaskDataCategory::Meta);
        task.get_pending_follower_additions()
            .map_or((0, 0), |pending| pending.counts())
    }

    fn set_aggregation_number(tt: &TurboTasks<TurboTasksBackend>, task: u32, number: u32) {
        let mut ctx = ExecuteContext::new(tt);
        ctx.task(id(task), TaskDataCategory::All)
            .set_aggregation_number(AggregationNumber {
                base: number,
                distance: 0,
                effective: number,
            });
    }

    // Child snapshot race:
    //
    // - A, F's completion (`connect_children`): adds C to F's children and captures F's uppers
    //   `[U]` under F's lock. It adds C to `U` only after releasing the lock.
    // - B, another operation (e.g. a parent's completion that no longer connects F): removes F's
    //   last inner edge to U. Under F's lock it sees F's new children, so it removes C from U.
    // - B's removal of C runs before A's addition of C.
    //
    // C is also reachable from U through F2, so U has to keep C's collectible. Only C emits it.

    /// 1 = U (aggregating), 2 = F (current-session dirty, completing), 3 = F2 (clean), 4 = C (only
    /// emitter).
    fn child_snapshot_base(
        start_f: fn(&TurboTasks<TurboTasksBackend>, u32),
    ) -> Arc<TurboTasks<TurboTasksBackend>> {
        let tt = setup_with_data(&[(1, UPPER), (2, INNER), (3, INNER), (4, INNER)], false);
        {
            let mut ctx = ExecuteContext::new(&tt);
            let mut c = ctx.task(id(4), TaskDataCategory::All);
            let _ = c.update_collectibles_positive_crossing(collectible(), 1);
        }
        seed_current_session_dirty(&tt, 2);
        start_f(&tt, 2);
        set_children(&tt, 3, &[4]);
        run(&tt, [add(1, 2), add(1, 3)]);
        assert_eq!(uppers(&tt, 4), vec![(id(1), 1)]);
        assert_eq!(aggregated(&tt, 1), 1);
        // U is dirty only because of F.
        assert_eq!(effects(&tt, 1), (1, 0, 0));
        assert!(blocks_strong_read(&tt, 1));
        tt
    }

    fn child_snapshot_fixture(
        start_f: fn(&TurboTasks<TurboTasksBackend>, u32),
    ) -> (Arc<TurboTasks<TurboTasksBackend>>, AggregationUpdateQueue) {
        let tt = child_snapshot_base(start_f);
        // A: F's completion adds C to its children. Its addition of C to U is still queued.
        let a_queue = publish_children(&tt, 2, &[4]);
        // B: removes F's last inner edge to U before A's queue runs.
        run(&tt, [remove(1, 2)]);
        (tt, a_queue)
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn child_snapshot_race_keeps_upper_dirty_until_completion_ends() {
        let (tt, a_queue) = child_snapshot_fixture(start_completion);
        assert_missing_collectible_blocks_strong_read(&tt, 1);
        // A's queued addition lands.
        run_paused(&tt, a_queue);
        assert_eq!(uppers(&tt, 4), vec![(id(1), 1)]);
        assert_eq!(aggregated(&tt, 1), 1);
        end_completion(&tt, 2);
        assert!(!blocks_strong_read(&tt, 1));
        tt.backend().verify_aggregation_edges();
    }

    // Follower entry race: like the child snapshot race, but the task that is detached isn't the
    // completing one. P's completion connects C, which becomes a follower of the aggregating F.
    //
    // - A, P's completion: the handler for P's upper F writes `F.followers[C]` under F's lock,
    //   captures F's uppers `[U']` and queues the addition of C to U'.
    // - B: removes F's last inner edge to U' before that job runs. Its snapshot of F's followers
    //   includes C, and it removes F's dirty contribution (which covers P) from U'.
    //
    // C is also reachable from U' through F2, so U' has to keep C's collectible.

    /// 1 = U' (aggregating, 300), 2 = F (aggregating, 100, inner of U'), 3 = F2 (10, inner of U'),
    /// 4 = C (200, only emitter, child of F2, so inner of U'), 5 = P (10, inner of F,
    /// current-session dirty). `completing_task` is marked as completing.
    ///
    /// Returns the backend after B, and A's paused queue: A's step runs the real handler for F up
    /// to the point where it has published the follower entry and queued the propagation.
    fn follower_entry_fixture(
        completing_task: u32,
    ) -> (Arc<TurboTasks<TurboTasksBackend>>, AggregationUpdateQueue) {
        let tt = setup_with_data(
            &[(1, 300), (2, UPPER), (3, INNER), (4, FOLLOWER), (5, INNER)],
            false,
        );
        {
            let mut ctx = ExecuteContext::new(&tt);
            let mut c = ctx.task(id(4), TaskDataCategory::All);
            let _ = c.update_collectibles_positive_crossing(collectible(), 1);
        }
        set_children(&tt, 3, &[4]);
        run(&tt, [add(1, 3), add(1, 2)]);
        seed_current_session_dirty(&tt, 5);
        start_completion(&tt, completing_task);
        run(&tt, [add(2, 5)]);
        assert_eq!(uppers(&tt, 2), vec![(id(1), 1)]);
        assert_eq!(uppers(&tt, 4), vec![(id(1), 1)]);
        assert_eq!(uppers(&tt, 5), vec![(id(2), 1)]);
        assert_eq!(aggregated(&tt, 1), 1);
        // U' is dirty only through F, which aggregates P.
        assert!(blocks_strong_read(&tt, 1));

        // A: P gets child C (as `connect_children` writes it), then the handler for P's upper F
        // places C. C (200) becomes a follower of F (100): F publishes `F.followers[C]` and
        // captures its uppers. The propagation to U' stays in A's queue.
        set_children(&tt, 5, &[4]);
        let mut a_queue = AggregationUpdateQueue::new_without_optimizations();
        {
            let mut ctx = ExecuteContext::new(&tt);
            a_queue.inner_of_upper_has_new_follower(&mut ctx, id(4), id(2), 1);
        }
        assert_eq!(followers(&tt, 2), vec![(id(4), 1)]);
        // B: removes F's last inner edge to U' in its own queue.
        run(&tt, [remove(1, 2)]);
        (tt, a_queue)
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn follower_entry_race_keeps_upper_dirty_while_propagation_is_queued() {
        // P (the producer) is completing, F (the detached task) isn't.
        let (tt, a_queue) = follower_entry_fixture(5);
        assert_missing_collectible_blocks_strong_read(&tt, 1);
        // A's queue continues: the addition of C to U' lands.
        run_paused(&tt, a_queue);
        assert_eq!(uppers(&tt, 4), vec![(id(1), 1)]);
        assert_eq!(aggregated(&tt, 1), 1);
        end_completion(&tt, 5);
        tt.backend().verify_aggregation_edges();
    }

    // The tests below cover the same race with dirty followers. B must not remove the dirty
    // container of a follower from an upper while the follower is still reachable from it,
    // otherwise a strongly consistent read of the upper returns before the follower is clean.

    /// Like the child snapshot race, but C is dirty and F is clean (but completing). After B, C is
    /// still reachable from U through F2, so U has to keep counting it as a dirty container.
    ///
    /// 1 = U (aggregating), 2 = F (completing), 3 = F2, 4 = C (dirty).
    fn dirty_child_snapshot_fixture() -> (Arc<TurboTasks<TurboTasksBackend>>, AggregationUpdateQueue)
    {
        let tt = setup_with_data(&[(1, UPPER), (2, INNER), (3, INNER), (4, INNER)], true);
        seed_current_session_dirty(&tt, 4);
        start_completion(&tt, 2);
        set_children(&tt, 3, &[4]);
        run(&tt, [add(1, 2), add(1, 3)]);
        assert_eq!(uppers(&tt, 4), vec![(id(1), 1)]);
        assert!(blocks_strong_read(&tt, 1), "U is dirty through C");
        // A: F's completion adds C to its children. Its addition of C to U is still queued.
        let a_queue = publish_children(&tt, 2, &[4]);
        // B: removes F's last inner edge to U before A's queue runs.
        run(&tt, [remove(1, 2)]);
        (tt, a_queue)
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn child_snapshot_race_keeps_dirty_container() {
        let (tt, a_queue) = dirty_child_snapshot_fixture();
        assert_eq!(
            uppers(&tt, 4),
            vec![(id(1), 1)],
            "C is still reachable through F2"
        );
        assert!(blocks_strong_read(&tt, 1), "C is still dirty");
        run_paused(&tt, a_queue);
        assert_eq!(uppers(&tt, 4), vec![(id(1), 1)]);
        assert!(blocks_strong_read(&tt, 1));
        end_completion(&tt, 2);
        assert_unblocks_when_clean(&tt, 1, &[4]);
        tt.backend().verify_aggregation_edges();
    }

    /// Makes the `dirty` tasks clean and asserts that `upper` doesn't block a strong read anymore:
    /// nothing is counted in it too often after all work has landed.
    fn assert_unblocks_when_clean(tt: &TurboTasks<TurboTasksBackend>, upper: u32, dirty: &[u32]) {
        for &task in dirty {
            make_clean(tt, task);
        }
        assert!(
            !blocks_strong_read(tt, upper),
            "upper {upper} still blocks a strong read after all tasks are clean"
        );
    }

    /// Like [`child_snapshot_race_keeps_dirty_container`], with a strongly consistent read of U
    /// that is started while the removal of C is parked. It must only complete when the collectible
    /// of C is back and C is clean.
    #[tokio::test(flavor = "multi_thread")]
    async fn child_snapshot_race_wakes_waiting_reader_when_clean() {
        use futures::FutureExt;
        use turbo_tasks::{ReadConsistency, ReadOutcome, ReadOutputOptions, ReadTracking};

        let strong_read = |tt: &TurboTasks<TurboTasksBackend>| {
            tt.backend()
                .try_read_task_output(
                    id(1),
                    None,
                    ReadOutputOptions {
                        tracking: ReadTracking::Untracked,
                        consistency: ReadConsistency::Strong,
                    },
                    tt,
                )
                .unwrap()
        };

        // 1 = U (aggregating), 2 = F (completing), 3 = F2, 4 = C (dirty, the only emitter).
        let tt = setup_with_data(&[(1, UPPER), (2, INNER), (3, INNER), (4, INNER)], false);
        {
            let mut ctx = ExecuteContext::new(&tt);
            let mut c = ctx.task(id(4), TaskDataCategory::All);
            let _ = c.update_collectibles_positive_crossing(collectible(), 1);
        }
        seed_current_session_dirty(&tt, 4);
        start_completion(&tt, 2);
        set_children(&tt, 3, &[4]);
        run(&tt, [add(1, 2), add(1, 3)]);
        assert_eq!(aggregated(&tt, 1), 1);
        {
            // U has an output to read, and is already active until clean, so the read doesn't
            // schedule the dirty tasks (they can't execute in this test). This is done after the
            // graph is built, so U's new inner tasks aren't scheduled either.
            let mut ctx = ExecuteContext::new(&tt);
            let mut upper = ctx.task(id(1), TaskDataCategory::All);
            upper.set_output(OutputValue::Cell(collectible().cell));
            upper
                .activeness_state_mut_or_insert(id(1))
                .set_active_until_clean();
        }

        let a_queue = publish_children(&tt, 2, &[4]);
        run(&tt, [remove(1, 2)]);
        assert_eq!(pending_counts(&tt, 2), (1, 1), "the removal of C is parked");
        // The reader starts while the removal is parked.
        let mut listener = match strong_read(&tt) {
            ReadOutcome::InProgress(listener) => listener,
            ReadOutcome::Value(_) => panic!(
                "the strong read completed while C is dirty (collectible count of U: {})",
                aggregated(&tt, 1)
            ),
            ReadOutcome::Scheduled(_) => panic!("U isn't scheduled"),
        };
        assert!((&mut listener).now_or_never().is_none());
        run_paused(&tt, a_queue);
        assert_eq!(pending_counts(&tt, 2), (0, 0));
        assert!((&mut listener).now_or_never().is_none(), "C is still dirty");
        end_completion(&tt, 2);

        make_clean(&tt, 4);
        assert!(
            (&mut listener).now_or_never().is_some(),
            "the reader is woken when C is clean"
        );
        assert!(
            matches!(strong_read(&tt), ReadOutcome::Value(_)),
            "the strong read completes now"
        );
        assert_eq!(aggregated(&tt, 1), 1);
        tt.backend().verify_aggregation_edges();
    }

    /// Like the child snapshot race, but C is placed as a follower of U, which is an inner of R.
    /// After B, C is still reachable from R through U and F2.
    #[tokio::test(flavor = "multi_thread")]
    async fn child_snapshot_race_keeps_dirty_follower() {
        // 1 = R (300), 2 = U (aggregating, 100), 3 = F (completing), 4 = F2, 5 = C (200, dirty).
        let tt = setup_with_data(
            &[(1, 300), (2, UPPER), (3, INNER), (4, INNER), (5, FOLLOWER)],
            true,
        );
        seed_current_session_dirty(&tt, 5);
        start_completion(&tt, 3);
        set_children(&tt, 4, &[5]);
        run(&tt, [add(1, 2), add(2, 4), add(2, 3)]);
        assert_eq!(followers(&tt, 2), vec![(id(5), 1)]);
        assert_eq!(uppers(&tt, 5), vec![(id(1), 1)]);
        assert!(blocks_strong_read(&tt, 1), "R is dirty through C");

        let a_queue = publish_children(&tt, 3, &[5]);
        run(&tt, [remove(2, 3)]);
        assert_eq!(
            followers(&tt, 2),
            vec![(id(5), 1)],
            "C is still a follower of U"
        );
        assert_eq!(uppers(&tt, 5), vec![(id(1), 1)]);
        assert!(blocks_strong_read(&tt, 1), "C is still dirty");

        run_paused(&tt, a_queue);
        assert_eq!(followers(&tt, 2), vec![(id(5), 1)]);
        assert_eq!(uppers(&tt, 5), vec![(id(1), 1)]);
        assert!(blocks_strong_read(&tt, 1));
        end_completion(&tt, 3);
        assert_unblocks_when_clean(&tt, 1, &[5]);
        tt.backend().verify_aggregation_edges();
    }

    /// The landing of A's addition of C to U publishes C's own child G (STEP 6e). B detaches F,
    /// and with it C, before that addition of G lands. G is still reachable from U through F2.
    ///
    /// F's addition of C is only settled once A's queue is drained, so the removal of C waits for
    /// the addition of G as well.
    #[tokio::test(flavor = "multi_thread")]
    async fn child_snapshot_race_keeps_dirty_grandchild() {
        // 1 = U (aggregating), 2 = F (completing), 3 = C, 4 = F2, 5 = G (dirty).
        let tt = setup_with_data(
            &[(1, UPPER), (2, INNER), (3, INNER), (4, INNER), (5, INNER)],
            true,
        );
        seed_current_session_dirty(&tt, 5);
        start_completion(&tt, 2);
        set_children(&tt, 3, &[5]);
        set_children(&tt, 4, &[5]);
        run(&tt, [add(1, 2), add(1, 4)]);
        assert_eq!(uppers(&tt, 5), vec![(id(1), 1)]);
        assert!(blocks_strong_read(&tt, 1), "U is dirty through G");

        let mut a_queue = publish_children(&tt, 2, &[3]);
        // A's first step: C becomes an inner of U and queues the addition of G to U.
        step(&tt, &mut a_queue);
        assert_eq!(uppers(&tt, 3), vec![(id(1), 1)]);
        // B: F (and with it C) is detached from U. The removal of C waits for A's queue.
        run(&tt, [remove(1, 2)]);
        assert_eq!(uppers(&tt, 3), vec![(id(1), 1)]);
        assert_eq!(pending_counts(&tt, 2), (1, 1));
        assert_eq!(
            uppers(&tt, 5),
            vec![(id(1), 1)],
            "G is still reachable through F2"
        );
        assert!(blocks_strong_read(&tt, 1), "G is still dirty");

        run_paused(&tt, a_queue);
        assert_eq!(uppers(&tt, 3), vec![]);
        assert_eq!(pending_counts(&tt, 2), (0, 0));
        assert_eq!(pending_counts(&tt, 3), (0, 0));
        assert_eq!(uppers(&tt, 5), vec![(id(1), 1)]);
        assert!(blocks_strong_read(&tt, 1));
        end_completion(&tt, 2);
        assert_unblocks_when_clean(&tt, 1, &[5]);
        tt.backend().verify_aggregation_edges();
    }

    /// F is attached to U twice and detached after each attachment, while the additions of F's
    /// child C that the attachments publish (STEP 6e) are still queued. C is also reachable through
    /// F2 all the time.
    #[tokio::test(flavor = "multi_thread")]
    async fn repeated_attach_and_detach_keeps_dirty_child() {
        // 1 = U (aggregating), 2 = F, 3 = F2, 4 = C (dirty).
        let tt = setup_with_data(&[(1, UPPER), (2, INNER), (3, INNER), (4, INNER)], true);
        seed_current_session_dirty(&tt, 4);
        set_children(&tt, 2, &[4]);
        set_children(&tt, 3, &[4]);
        run(&tt, [add(1, 3)]);
        assert_eq!(uppers(&tt, 4), vec![(id(1), 1)]);

        let attach = |tt: &TurboTasks<TurboTasksBackend>| {
            let mut queue = AggregationUpdateQueue::new_without_optimizations();
            queue.push(add(1, 2));
            // F becomes an inner of U and queues the addition of C to U.
            step(tt, &mut queue);
            assert_eq!(uppers(tt, 2), vec![(id(1), 1)]);
            queue
        };
        let check = |tt: &TurboTasks<TurboTasksBackend>, when: &str| {
            assert!(
                uppers(tt, 4).iter().any(|&(upper, _)| upper == id(1)),
                "C is still reachable through F2 {when}"
            );
            assert!(blocks_strong_read(tt, 1), "C is still dirty {when}");
        };

        let first = attach(&tt);
        run(&tt, [remove(1, 2)]);
        check(&tt, "after the first detach");
        let second = attach(&tt);
        check(&tt, "after the second attach");
        run(&tt, [remove(1, 2)]);
        check(&tt, "after the second detach");
        // The second attachment's addition lands first, the first one's afterwards.
        run_paused(&tt, second);
        check(&tt, "after the second addition");
        run_paused(&tt, first);
        assert_eq!(uppers(&tt, 4), vec![(id(1), 1)]);
        assert_eq!(uppers(&tt, 2), vec![]);
        assert!(blocks_strong_read(&tt, 1));
        assert_unblocks_when_clean(&tt, 1, &[4]);
        tt.backend().verify_aggregation_edges();
    }

    /// The removal waits until F has no pending addition of C anymore, also for an addition queued
    /// by a later attachment. Meanwhile, C is counted in U once more, which is safe.
    #[tokio::test(flavor = "multi_thread")]
    async fn detach_waits_for_all_pending_additions_of_the_follower() {
        // 1 = U (aggregating), 2 = F, 3 = F2, 4 = C (dirty).
        let tt = setup_with_data(&[(1, UPPER), (2, INNER), (3, INNER), (4, INNER)], true);
        seed_current_session_dirty(&tt, 4);
        set_children(&tt, 2, &[4]);
        set_children(&tt, 3, &[4]);
        run(&tt, [add(1, 3)]);

        let mut first = AggregationUpdateQueue::new_without_optimizations();
        first.push(add(1, 2));
        step(&tt, &mut first);
        assert_eq!(
            pending_counts(&tt, 2),
            (1, 0),
            "F's addition of C is pending"
        );
        run(&tt, [remove(1, 2)]);
        assert_eq!(uppers(&tt, 4), vec![(id(1), 1)]);
        assert_eq!(
            pending_counts(&tt, 2),
            (1, 1),
            "the removal of C waits for it"
        );
        // F is attached again; its addition of C stays queued.
        let mut second = AggregationUpdateQueue::new_without_optimizations();
        second.push(add(1, 2));
        step(&tt, &mut second);
        assert_eq!(pending_counts(&tt, 2), (2, 1));
        // The first addition lands. The removal still waits for the second one, so C is reachable
        // through F2 and the first attachment.
        run_paused(&tt, first);
        assert_eq!(uppers(&tt, 4), vec![(id(1), 2)]);
        assert_eq!(pending_counts(&tt, 2), (1, 1));
        // The second addition lands, and then the removal runs.
        run_paused(&tt, second);
        assert_eq!(pending_counts(&tt, 2), (0, 0));
        // F is attached once, and C is reachable through F and F2.
        assert_eq!(uppers(&tt, 4), vec![(id(1), 2)]);
        assert_unblocks_when_clean(&tt, 1, &[4]);
        tt.backend().verify_aggregation_edges();
    }

    /// Two tasks that become inner of U in one batch both publish their child C, as one addition
    /// of C with count 2. Only one of them is detached before that addition lands.
    #[tokio::test(flavor = "multi_thread")]
    async fn batched_attach_and_detach_keeps_dirty_child() {
        // 1 = U (aggregating), 2 = X1, 3 = X2, 4 = F2, 5 = C (dirty).
        let tt = setup_with_data(
            &[(1, UPPER), (2, INNER), (3, INNER), (4, INNER), (5, INNER)],
            true,
        );
        seed_current_session_dirty(&tt, 5);
        for parent in [2, 3, 4] {
            set_children(&tt, parent, &[5]);
        }
        run(&tt, [add(1, 4)]);
        assert_eq!(uppers(&tt, 5), vec![(id(1), 1)]);

        let mut a_queue = AggregationUpdateQueue::new_without_optimizations();
        a_queue.push(AggregationUpdateJob::InnerOfUpperHasNewFollowers {
            upper_id: id(1),
            new_follower_ids: smallvec![id(2), id(3)],
        });
        // X1 and X2 become inner of U and queue the addition of C to U with count 2.
        step(&tt, &mut a_queue);
        assert_eq!(uppers(&tt, 2), vec![(id(1), 1)]);
        assert_eq!(uppers(&tt, 3), vec![(id(1), 1)]);
        assert_eq!(uppers(&tt, 5), vec![(id(1), 1)]);
        // Each of them published its own pending addition.
        assert_eq!(pending_counts(&tt, 2), (1, 0));
        assert_eq!(pending_counts(&tt, 3), (1, 0));

        run(&tt, [remove(1, 2)]);
        assert_eq!(
            pending_counts(&tt, 2),
            (1, 1),
            "only X1's removal of C waits"
        );
        assert_eq!(pending_counts(&tt, 3), (1, 0));
        assert_eq!(
            uppers(&tt, 5),
            vec![(id(1), 1)],
            "C is still reachable through F2"
        );
        assert!(blocks_strong_read(&tt, 1));

        run_paused(&tt, a_queue);
        // C is reachable through X2 and F2.
        assert_eq!(uppers(&tt, 5), vec![(id(1), 2)]);
        assert!(blocks_strong_read(&tt, 1));
        assert_unblocks_when_clean(&tt, 1, &[5]);
        tt.backend().verify_aggregation_edges();
    }

    /// The aggregating F gets the follower C and queues its addition to F's upper U'. Before it
    /// lands, F loses C again (`remove_follower_edges`). C is still reachable from U' through F2.
    #[tokio::test(flavor = "multi_thread")]
    async fn lost_follower_waits_for_its_addition_to_the_uppers() {
        // 1 = U' (300), 2 = F (aggregating, 100), 3 = F2, 4 = C (200, dirty).
        let tt = setup_with_data(&[(1, 300), (2, UPPER), (3, INNER), (4, FOLLOWER)], true);
        seed_current_session_dirty(&tt, 4);
        set_children(&tt, 3, &[4]);
        run(&tt, [add(1, 3), add(1, 2)]);
        assert_eq!(uppers(&tt, 4), vec![(id(1), 1)]);

        // A: C becomes a follower of F. Its addition to U' stays in A's queue.
        let mut a_queue = AggregationUpdateQueue::new_without_optimizations();
        {
            let mut ctx = ExecuteContext::new(&tt);
            a_queue.inner_of_upper_has_new_follower(&mut ctx, id(4), id(2), 1);
        }
        assert_eq!(followers(&tt, 2), vec![(id(4), 1)]);
        assert_eq!(pending_counts(&tt, 2), (1, 0));
        // B: F loses C again.
        run(&tt, [remove(2, 4)]);
        assert_eq!(followers(&tt, 2), vec![]);
        assert_eq!(pending_counts(&tt, 2), (1, 1));
        assert_eq!(
            uppers(&tt, 4),
            vec![(id(1), 1)],
            "C is still reachable through F2"
        );
        assert!(blocks_strong_read(&tt, 1), "C is still dirty");

        run_paused(&tt, a_queue);
        assert_eq!(uppers(&tt, 4), vec![(id(1), 1)]);
        assert!(blocks_strong_read(&tt, 1));
        assert_unblocks_when_clean(&tt, 1, &[4]);
        tt.backend().verify_aggregation_edges();
    }

    /// T becomes inner of U and queues the addition of its follower C to U. Before it lands, T
    /// becomes a follower of U by balancing (`balance_edge` makes it a follower), which removes T's
    /// followers from U. C is still reachable from U through F2.
    #[tokio::test(flavor = "multi_thread")]
    async fn balancing_to_follower_waits_for_pending_additions() {
        // 1 = R (300), 2 = U (aggregating, 100), 3 = T (aggregating, 50), 4 = F2, 5 = C (200,
        // dirty).
        let tt = setup_with_data(
            &[(1, 300), (2, UPPER), (3, 50), (4, INNER), (5, FOLLOWER)],
            true,
        );
        seed_current_session_dirty(&tt, 5);
        set_children(&tt, 4, &[5]);
        run(&tt, [add(3, 5), add(1, 2), add(2, 4)]);
        assert_eq!(followers(&tt, 3), vec![(id(5), 1)]);
        assert_eq!(followers(&tt, 2), vec![(id(5), 1)]);
        assert_eq!(uppers(&tt, 5), vec![(id(1), 1)]);

        // A: T becomes inner of U and queues the addition of C to U.
        let mut a_queue = AggregationUpdateQueue::new_without_optimizations();
        a_queue.push(add(2, 3));
        step(&tt, &mut a_queue);
        assert_eq!(uppers(&tt, 3), vec![(id(2), 1)]);
        assert_eq!(pending_counts(&tt, 3), (1, 0));
        // B: T is now aggregating above U, so it's balanced to a follower of U.
        set_aggregation_number(&tt, 3, 150);
        run(&tt, [balance(2, 3)]);
        assert_eq!(uppers(&tt, 3), vec![(id(1), 1)]);
        assert_eq!(pending_counts(&tt, 3), (1, 1));
        assert!(
            followers(&tt, 2).contains(&(id(5), 1)),
            "C is still a follower of U through F2"
        );
        assert!(uppers(&tt, 5).iter().any(|&(upper, _)| upper == id(1)));
        assert!(blocks_strong_read(&tt, 1), "C is still dirty");

        run_paused(&tt, a_queue);
        assert_eq!(pending_counts(&tt, 3), (0, 0));
        assert!(followers(&tt, 2).contains(&(id(5), 1)));
        assert!(blocks_strong_read(&tt, 1));
        assert_unblocks_when_clean(&tt, 1, &[5]);
        tt.backend().verify_aggregation_edges();
    }

    /// U gets the follower T and queues the addition of T to U's upper R. Before it lands, T
    /// becomes inner of U by balancing (`balance_edge` makes it inner), which removes T from R as a
    /// follower of U. T is still reachable from R through F2.
    #[tokio::test(flavor = "multi_thread")]
    async fn balancing_to_inner_waits_for_pending_additions() {
        // 1 = R (300), 2 = U (aggregating, 100), 3 = T (200, dirty), 4 = F2.
        let tt = setup_with_data(&[(1, 300), (2, UPPER), (3, FOLLOWER), (4, INNER)], true);
        seed_current_session_dirty(&tt, 3);
        set_children(&tt, 4, &[3]);
        run(&tt, [add(1, 4), add(1, 2)]);
        assert_eq!(uppers(&tt, 3), vec![(id(1), 1)]);

        // A: T becomes a follower of U and queues the addition of T to R.
        let mut a_queue = AggregationUpdateQueue::new_without_optimizations();
        a_queue.push(add(2, 3));
        step(&tt, &mut a_queue);
        assert_eq!(followers(&tt, 2), vec![(id(3), 1)]);
        assert_eq!(pending_counts(&tt, 2), (1, 0));
        // B: T is now below U, so it's balanced to an inner of U.
        set_aggregation_number(&tt, 3, 50);
        run(&tt, [balance(2, 3)]);
        assert_eq!(followers(&tt, 2), vec![]);
        assert_eq!(pending_counts(&tt, 2), (1, 1));
        assert!(
            uppers(&tt, 3).contains(&(id(1), 1)),
            "T is still reachable from R through F2"
        );

        run_paused(&tt, a_queue);
        assert_eq!(pending_counts(&tt, 2), (0, 0));
        assert_eq!(uppers(&tt, 3), vec![(id(1), 1), (id(2), 1)]);
        assert!(blocks_strong_read(&tt, 1));
        assert_unblocks_when_clean(&tt, 1, &[3]);
        tt.backend().verify_aggregation_edges();
    }

    /// A pending addition is settled only after its queue ran all other work, so after the addition
    /// was fully applied. Until then, the removal stays parked.
    #[tokio::test(flavor = "multi_thread")]
    async fn pending_additions_settle_when_the_queue_is_drained() {
        let (tt, mut a_queue) = dirty_child_snapshot_fixture();
        assert_eq!(pending_counts(&tt, 2), (1, 1));
        // A's addition of C to U runs.
        step(&tt, &mut a_queue);
        assert_eq!(
            uppers(&tt, 4),
            vec![(id(1), 2)],
            "C is added to U through F"
        );
        assert_eq!(pending_counts(&tt, 2), (1, 1), "the removal still waits");
        run_paused(&tt, a_queue);
        assert_eq!(pending_counts(&tt, 2), (0, 0));
        assert_eq!(uppers(&tt, 4), vec![(id(1), 1)]);
        end_completion(&tt, 2);
        assert_unblocks_when_clean(&tt, 1, &[4]);
        tt.backend().verify_aggregation_edges();
    }

    /// F publishes its new child C, while its old child D was added to U long ago. When F is
    /// detached before the addition of C lands, only the removal of C is parked: D has no pending
    /// addition, so it's removed right away.
    #[tokio::test(flavor = "multi_thread")]
    async fn detach_parks_only_followers_with_pending_additions() {
        // 1 = U (aggregating), 2 = F (completing), 3 = F2, 4 = C (dirty), 5 = D.
        let tt = setup_with_data(
            &[(1, UPPER), (2, INNER), (3, INNER), (4, INNER), (5, INNER)],
            true,
        );
        seed_current_session_dirty(&tt, 4);
        start_completion(&tt, 2);
        set_children(&tt, 2, &[5]);
        set_children(&tt, 3, &[4]);
        run(&tt, [add(1, 2), add(1, 3)]);
        assert_eq!(uppers(&tt, 5), vec![(id(1), 1)]);
        // A: F's completion connects C. Its addition of C to U is still queued.
        let a_queue = publish_children(&tt, 2, &[4]);
        // B: detaches F before A's queue runs.
        run(&tt, [remove(1, 2)]);
        assert_eq!(
            uppers(&tt, 5),
            vec![],
            "D has no pending addition, so it's removed right away"
        );
        assert_eq!(
            uppers(&tt, 4),
            vec![(id(1), 1)],
            "C is still reachable through F2"
        );
        assert_eq!(
            pending_counts(&tt, 2),
            (1, 1),
            "only the removal of C is parked"
        );
        run_paused(&tt, a_queue);
        assert_eq!(pending_counts(&tt, 2), (0, 0));
        assert_eq!(uppers(&tt, 4), vec![(id(1), 1)]);
        end_completion(&tt, 2);
        assert_unblocks_when_clean(&tt, 1, &[4]);
        tt.backend().verify_aggregation_edges();
    }

    /// Pending additions and parked removals are only kept in memory, so their tasks can't be
    /// evicted.
    #[tokio::test(flavor = "multi_thread")]
    async fn pending_additions_are_unevictable() {
        use crate::backend::storage_schema::{UnevictableReason, ValueEvictability};

        let is_in_progress = |tt: &TurboTasks<TurboTasksBackend>, task: u32| {
            matches!(
                tt.backend().storage.access_mut(id(task)).evictability().1,
                ValueEvictability::Unevictable(UnevictableReason::InProgress)
            )
        };
        let (tt, a_queue) = dirty_child_snapshot_fixture();
        // F (2) is completing; end that first so only the pending state keeps it.
        end_completion(&tt, 2);
        assert_eq!(pending_counts(&tt, 2), (1, 1));
        assert!(is_in_progress(&tt, 2));
        run_paused(&tt, a_queue);
        assert_eq!(pending_counts(&tt, 2), (0, 0));
        assert!(!is_in_progress(&tt, 2));
    }

    /// A snapshot waits for the operation that settles a pending addition and runs the removal
    /// that waited for it, even though the operation that parked the removal is done.
    #[tokio::test(flavor = "multi_thread")]
    async fn snapshot_waits_for_parked_removals() {
        use std::{
            sync::atomic::{AtomicBool, Ordering},
            time::Duration,
        };

        // 1 = U (aggregating), 2 = F (completing), 3 = F2, 4 = C (dirty).
        let tt = setup_with_storage(
            &[(1, UPPER), (2, INNER), (3, INNER), (4, INNER)],
            true,
            StorageMode::ReadWriteOnShutdown,
        );
        seed_current_session_dirty(&tt, 4);
        start_completion(&tt, 2);
        set_children(&tt, 3, &[4]);
        run(&tt, [add(1, 2), add(1, 3)]);

        // A: F's completion connects C, in an operation that is still running.
        let mut a_ctx = ExecuteContext::new(&tt);
        let mut a_queue = publish_children_with(&mut a_ctx, 2, &[4]);
        // B: detaches F in its own operation, which finishes.
        run(&tt, [remove(1, 2)]);
        assert_eq!(pending_counts(&tt, 2), (1, 1));

        // A snapshot starts on another thread.
        let snapshotted = Arc::new(AtomicBool::new(false));
        let snapshot = std::thread::spawn({
            let tt = tt.clone();
            let snapshotted = snapshotted.clone();
            move || {
                let phase = tt.backend().snapshot_coord.begin_snapshot(|_| {});
                // Nothing is pending while the snapshot runs.
                tt.backend().verify_aggregation_edges();
                drop(phase);
                snapshotted.store(true, Ordering::SeqCst);
            }
        });
        std::thread::sleep(Duration::from_millis(100));
        assert!(
            !snapshotted.load(Ordering::SeqCst),
            "the snapshot must wait for A's operation"
        );

        a_queue.execute(&mut a_ctx);
        drop(a_ctx);
        snapshot.join().unwrap();
        assert!(snapshotted.load(Ordering::SeqCst));
        assert_eq!(pending_counts(&tt, 2), (0, 0));
        assert_eq!(uppers(&tt, 4), vec![(id(1), 1)]);
        end_completion(&tt, 2);
    }

    /// The backend stops only after the operation that settles a pending addition ran the removal
    /// that waited for it, even though the operation that parked the removal is done.
    #[tokio::test(flavor = "multi_thread")]
    #[cfg_attr(target_family = "wasm", ignore = "parking_lot cannot block on wasm")]
    async fn stopping_waits_for_parked_removals() {
        use std::{
            sync::atomic::{AtomicBool, Ordering},
            time::Duration,
        };

        // 1 = U (aggregating), 2 = F (completing), 3 = F2, 4 = C (dirty).
        let tt = setup_with_storage(
            &[(1, UPPER), (2, INNER), (3, INNER), (4, INNER)],
            true,
            StorageMode::ReadWriteOnShutdown,
        );
        seed_current_session_dirty(&tt, 4);
        start_completion(&tt, 2);
        set_children(&tt, 3, &[4]);
        run(&tt, [add(1, 2), add(1, 3)]);

        // A: F's completion connects C, in an operation that holds off shutdown, like external
        // calls into the backend do.
        let mut a_ctx = tt
            .backend()
            .try_execute_context(&tt)
            .expect("the backend isn't stopping");
        let mut a_queue = publish_children_with(&mut a_ctx, 2, &[4]);
        // B: detaches F in its own operation, which finishes.
        run(&tt, [remove(1, 2)]);
        assert_eq!(pending_counts(&tt, 2), (1, 1));

        // The backend is stopped.
        let stopped = Arc::new(AtomicBool::new(false));
        let stop = tokio::spawn({
            let tt = tt.clone();
            let stopped = stopped.clone();
            async move {
                tt.stop_and_wait().await;
                stopped.store(true, Ordering::SeqCst);
            }
        });
        tokio::time::sleep(Duration::from_millis(100)).await;
        assert!(
            !stopped.load(Ordering::SeqCst),
            "stopping must wait for A's operation"
        );

        a_queue.execute(&mut a_ctx);
        // A still holds off shutdown, so the storage is still there: nothing is pending anymore.
        assert_eq!(pending_counts(&tt, 2), (0, 0));
        assert_eq!(uppers(&tt, 4), vec![(id(1), 1)]);
        tt.backend().verify_aggregation_edges();
        end_completion(&tt, 2);
        drop(a_ctx);
        stop.await.unwrap();
        assert!(stopped.load(Ordering::SeqCst));
    }

    /// Makes `task` clean, like the end of its execution, and propagates it.
    fn make_clean(tt: &TurboTasks<TurboTasksBackend>, task: u32) {
        let mut ctx = ExecuteContext::new(tt);
        let job = ctx
            .task(id(task), TaskDataCategory::All)
            .update_dirty_state(None);
        let mut queue = AggregationUpdateQueue::new_without_optimizations();
        queue.extend(job);
        queue.execute(&mut ctx);
    }

    /// The setup of the second path tests: U (1) with the dirty, completing parents F1 (2) and F2
    /// (3), and C (4) with the child G (5). C and G aren't in U yet.
    ///
    /// A: F1 connects C. A's first job makes C inner of U and queues the addition of C's child G
    /// (STEP 6e). F2 connects C as well, which only increments C's existing inner edge, and
    /// becomes clean. Then F1 is detached, which leaves C in U through F2.
    ///
    /// Returns A's queue, which still holds the addition of G.
    fn second_path_fixture(
        tt: &TurboTasks<TurboTasksBackend>,
        dirty_g: bool,
    ) -> AggregationUpdateQueue {
        for parent in [2, 3] {
            seed_current_session_dirty(tt, parent);
            start_completion(tt, parent);
        }
        if dirty_g {
            seed_current_session_dirty(tt, 5);
        } else {
            let mut ctx = ExecuteContext::new(tt);
            let mut g = ctx.task(id(5), TaskDataCategory::All);
            g.set_output(OutputValue::Cell(collectible().cell));
            let _ = g.update_collectibles_positive_crossing(collectible(), 1);
        }
        set_children(tt, 4, &[5]);
        run(tt, [add(1, 2), add(1, 3)]);
        assert!(blocks_strong_read(tt, 1), "U is dirty through F1 and F2");

        // A: F1 connects C. Only the first job runs: C becomes inner of U.
        let mut a_queue = publish_children(tt, 2, &[4]);
        step(tt, &mut a_queue);
        assert_eq!(uppers(tt, 4), vec![(id(1), 1)]);
        assert_eq!(uppers(tt, 5), vec![], "the addition of G is still queued");

        // F2 connects C too and finishes.
        run_paused(tt, publish_children(tt, 3, &[4]));
        assert_eq!(uppers(tt, 4), vec![(id(1), 2)]);
        make_clean(tt, 3);
        end_completion(tt, 3);

        // F1 is detached. C stays in U through F2. F1's addition of C isn't settled until A's queue
        // is drained, so the removal of C is parked meanwhile.
        run(tt, [remove(1, 2)]);
        assert_eq!(uppers(tt, 4), vec![(id(1), 2)]);
        a_queue
    }

    /// G is reachable from U through F2 and C, so while it's dirty, U must block a strong read,
    /// even though the propagation of G to U is still queued in A.
    #[tokio::test(flavor = "multi_thread")]
    #[cfg_attr(
        target_family = "wasm",
        ignore = "fails until fixed, and a panic aborts all tests on wasm"
    )]
    async fn second_path_does_not_borrow_unfinished_subtree() {
        // 1 = U (aggregating), 2 = F1, 3 = F2, 4 = C, 5 = G (dirty).
        let tt = setup_with_data(
            &[(1, UPPER), (2, INNER), (3, INNER), (4, INNER), (5, INNER)],
            true,
        );
        let a_queue = second_path_fixture(&tt, true);
        assert!(
            blocks_strong_read(&tt, 1),
            "G is dirty and reachable from U through F2 and C"
        );

        run_paused(&tt, a_queue);
        assert_eq!(uppers(&tt, 5), vec![(id(1), 1)]);
        assert!(blocks_strong_read(&tt, 1));
        make_clean(&tt, 5);
        end_completion(&tt, 2);
        assert!(!blocks_strong_read(&tt, 1));
        tt.backend().verify_aggregation_edges();
    }

    /// Like [`second_path_does_not_borrow_unfinished_subtree`], with a clean G that emits the
    /// collectible: while U misses it, U must block a strong read.
    #[tokio::test(flavor = "multi_thread")]
    #[cfg_attr(
        target_family = "wasm",
        ignore = "fails until fixed, and a panic aborts all tests on wasm"
    )]
    async fn second_path_does_not_borrow_unfinished_collectibles() {
        // 1 = U (aggregating), 2 = F1, 3 = F2, 4 = C, 5 = G (emits the collectible).
        let tt = setup_with_data(
            &[(1, UPPER), (2, INNER), (3, INNER), (4, INNER), (5, INNER)],
            false,
        );
        let a_queue = second_path_fixture(&tt, false);
        assert_missing_collectible_blocks_strong_read(&tt, 1);

        run_paused(&tt, a_queue);
        assert_eq!(aggregated(&tt, 1), 1);
        end_completion(&tt, 2);
        assert!(!blocks_strong_read(&tt, 1));
        tt.backend().verify_aggregation_edges();
    }
}

/// Deterministic tests of delayed collectible propagation (see `stage_outgoing_collectibles`).
#[cfg(test)]
mod delayed_collectibles_tests {
    use smallvec::smallvec;
    use turbo_tasks::{TaskPriority, TurboTasks};

    use super::{
        AggregatedDataUpdate, AggregationUpdateQueue, check_pending_collectibles_invariant,
        follower_debt_tests::{
            FOLLOWER, INNER, UPPER, add, aggregated, balance, collectible, id, remove, run,
            setup_with_data, uppers,
        },
        stage_outgoing_collectibles,
    };
    use crate::{
        backend::{
            TaskDataCategory, TurboTasksBackend,
            operation::{ExecuteContext, UpdateCollectibleOperation},
            storage_schema::TaskStorageAccessors,
        },
        data::{AggregationNumber, CellRef, CollectibleRef, Dirtyness},
    };

    fn set_dirty(tt: &TurboTasks<TurboTasksBackend>, task: u32, dirty: bool) {
        let mut ctx = ExecuteContext::new(tt);
        let job = {
            let mut task = ctx.task(id(task), TaskDataCategory::All);
            task.update_dirty_state(dirty.then_some(Dirtyness::Dirty {
                parent_priority: TaskPriority::leaf(),
                #[cfg(feature = "task_dirty_cause")]
                cause: turbo_tasks::TaskDirtyCause::InitialDirty,
            }))
        };
        if let Some(job) = job {
            let mut queue = AggregationUpdateQueue::new_without_optimizations();
            queue.push(job);
            queue.execute(&mut ctx);
        }
    }

    fn emit(tt: &TurboTasks<TurboTasksBackend>, task: u32, count: i32) {
        UpdateCollectibleOperation::run(id(task), collectible(), count, ExecuteContext::new(tt));
    }

    fn pending(tt: &TurboTasks<TurboTasksBackend>, task: u32) -> i32 {
        let mut ctx = ExecuteContext::new(tt);
        let task = ctx.task(id(task), TaskDataCategory::Meta);
        task.get_pending_collectibles(&collectible())
            .copied()
            .unwrap_or_default()
    }

    fn has_dirty_containers(tt: &TurboTasks<TurboTasksBackend>, task: u32) -> bool {
        let mut ctx = ExecuteContext::new(tt);
        let task = ctx.task(id(task), TaskDataCategory::Meta);
        task.has_dirty_containers()
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn changes_net_while_dirty_and_flush_with_clean() {
        let tt = setup_with_data(&[(1, UPPER), (2, INNER)], false);
        run(&tt, [add(1, 2)]);
        set_dirty(&tt, 2, true);
        assert!(has_dirty_containers(&tt, 1));

        emit(&tt, 2, 1);
        assert_eq!((aggregated(&tt, 1), pending(&tt, 2)), (0, 1));
        emit(&tt, 2, -1);
        assert_eq!((aggregated(&tt, 1), pending(&tt, 2)), (0, 0));
        emit(&tt, 2, 1);
        assert_eq!((aggregated(&tt, 1), pending(&tt, 2)), (0, 1));

        set_dirty(&tt, 2, false);
        assert!(!has_dirty_containers(&tt, 1));
        assert_eq!((aggregated(&tt, 1), pending(&tt, 2)), (1, 0));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn edges_use_the_published_contribution() {
        let tt = setup_with_data(&[(1, UPPER), (2, INNER), (3, UPPER)], false);
        run(&tt, [add(1, 2)]);
        set_dirty(&tt, 2, true);
        emit(&tt, 2, 1);

        run(&tt, [add(3, 2)]);
        assert_eq!((aggregated(&tt, 1), aggregated(&tt, 3)), (0, 0));

        set_dirty(&tt, 2, false);
        assert_eq!((aggregated(&tt, 1), aggregated(&tt, 3)), (1, 1));

        run(&tt, [remove(3, 2)]);
        assert_eq!((aggregated(&tt, 1), aggregated(&tt, 3)), (1, 0));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn dirty_children_delay_changes_until_clean() {
        // 3 is dirty, which makes 2 a task with a dirty container, while 2 itself is clean.
        let tt = setup_with_data(&[(1, UPPER + 1), (2, UPPER), (3, INNER)], false);
        run(&tt, [add(1, 2), add(2, 3)]);
        set_dirty(&tt, 3, true);
        assert!(has_dirty_containers(&tt, 2));

        emit(&tt, 2, 1);
        assert_eq!((aggregated(&tt, 1), pending(&tt, 2)), (0, 1));

        // The child becoming clean makes 2 clean, which sends the pending changes.
        set_dirty(&tt, 3, false);
        assert!(!has_dirty_containers(&tt, 1));
        assert_eq!((aggregated(&tt, 1), pending(&tt, 2)), (1, 0));
    }

    /// A task that read the collectibles of an upper, so it is invalidated when they change.
    const READER: u32 = 999;

    /// Registers `READER` as a dependent of the collectibles of `upper`.
    fn add_reader(tt: &TurboTasks<TurboTasksBackend>, upper: u32) {
        let mut ctx = ExecuteContext::new(tt);
        let mut task = ctx.task(id(upper), TaskDataCategory::All);
        let _ = task.add_collectibles_dependents((collectible().collectible_type, id(READER)));
    }

    /// Whether `READER` was invalidated.
    fn reader_is_dirty(tt: &TurboTasks<TurboTasksBackend>) -> bool {
        let mut ctx = ExecuteContext::new(tt);
        let task = ctx.task(id(READER), TaskDataCategory::All);
        task.get_dirty().is_some()
    }

    fn set_aggregation_number(tt: &TurboTasks<TurboTasksBackend>, task: u32, number: u32) {
        let mut ctx = ExecuteContext::new(tt);
        let mut task = ctx.task(id(task), TaskDataCategory::All);
        task.set_aggregation_number(AggregationNumber {
            base: number,
            distance: 0,
            effective: number,
        });
    }

    /// A task that becomes an inner task of a new upper while it has pending changes contributes
    /// only its published collectibles. Its own collectibles and the subtracted pending changes
    /// must net out before they are applied, so the new upper never sees the unpublished
    /// collectible appear and disappear again, which would invalidate its readers.
    #[tokio::test(flavor = "multi_thread")]
    async fn new_inner_edge_nets_out_pending_changes() {
        // 2 is a follower of 1, and an inner task of 3, so changes of 2 are staged for 3.
        let tt = setup_with_data(
            &[(1, UPPER), (2, FOLLOWER), (3, FOLLOWER + 1), (READER, 0)],
            false,
        );
        run(&tt, [add(1, 2), add(3, 2)]);
        set_dirty(&tt, 2, true);
        emit(&tt, 2, 1);
        assert_eq!(pending(&tt, 2), 1);
        add_reader(&tt, 1);

        // Lowering the aggregation number of 2 turns the follower edge into an inner edge.
        set_aggregation_number(&tt, 2, INNER);
        run(&tt, [balance(1, 2)]);
        assert_eq!(uppers(&tt, 2), vec![(id(1), 1), (id(3), 1)]);
        assert_eq!((aggregated(&tt, 1), aggregated(&tt, 3)), (0, 0));
        assert!(
            !reader_is_dirty(&tt),
            "the unpublished collectible must not invalidate the reader"
        );

        set_dirty(&tt, 2, false);
        assert_eq!((aggregated(&tt, 1), aggregated(&tt, 3)), (1, 1));
        assert!(reader_is_dirty(&tt), "publishing invalidates the reader");
    }

    /// A dirty task without uppers delays its changes too: an executing task can temporarily have
    /// collectibles that it removes again before it's clean.
    #[tokio::test(flavor = "multi_thread")]
    async fn changes_without_uppers_are_delayed_until_clean() {
        let tt = setup_with_data(&[(1, UPPER), (2, INNER)], false);
        set_dirty(&tt, 2, true);
        emit(&tt, 2, 1);
        assert_eq!(pending(&tt, 2), 1);

        // A new upper sees only the published contribution.
        run(&tt, [add(1, 2)]);
        assert_eq!((aggregated(&tt, 1), pending(&tt, 2)), (0, 1));

        set_dirty(&tt, 2, false);
        assert_eq!((aggregated(&tt, 1), pending(&tt, 2)), (1, 0));
    }

    /// Without uppers, becoming clean drops the pending changes: nobody has seen them.
    #[tokio::test(flavor = "multi_thread")]
    async fn clean_without_uppers_drops_pending_changes() {
        let tt = setup_with_data(&[(1, UPPER), (2, INNER)], false);
        set_dirty(&tt, 2, true);
        emit(&tt, 2, 1);
        assert_eq!(pending(&tt, 2), 1);
        set_dirty(&tt, 2, false);
        assert_eq!(pending(&tt, 2), 0);

        // The collectible is still part of the contribution of 2.
        run(&tt, [add(1, 2)]);
        assert_eq!(aggregated(&tt, 1), 1);
    }

    /// `from_task` subtracts each pending count once, even when an aggregating task lists a
    /// collectible twice (own and aggregated), and adds pending removals.
    #[tokio::test(flavor = "multi_thread")]
    async fn from_task_nets_pending_changes() {
        let tt = setup_with_data(&[(2, UPPER)], false);
        let other = other_collectible();
        let mut ctx = ExecuteContext::new(&tt);
        let mut task = ctx.task(id(2), TaskDataCategory::All);
        let _ = task.update_collectibles_positive_crossing(collectible(), 1);
        task.update_aggregated_collectibles(collectible(), |_| Some(1));
        let _ = task.update_pending_collectibles_count(collectible(), 1);
        let _ = task.update_pending_collectibles_count(other, -1);
        let mut update = AggregatedDataUpdate::from_task(&mut task).collectibles_update;
        update.sort_by_key(|(collectible, _)| collectible.cell.task);
        assert_eq!(update.as_slice(), [(collectible(), 1), (other, 1)]);
    }

    /// When both the own and the aggregated entry of a collectible are pending, `from_task` must
    /// not leave opposite entries for it.
    #[tokio::test(flavor = "multi_thread")]
    async fn from_task_combines_own_and_aggregated_entries() {
        let tt = setup_with_data(&[(2, UPPER)], false);
        let mut ctx = ExecuteContext::new(&tt);
        let mut task = ctx.task(id(2), TaskDataCategory::All);
        let _ = task.update_collectibles_positive_crossing(collectible(), 1);
        task.update_aggregated_collectibles(collectible(), |_| Some(1));
        let _ = task.update_pending_collectibles_count(collectible(), 2);
        let update = AggregatedDataUpdate::from_task(&mut task).collectibles_update;
        assert!(update.is_empty(), "{update:?}");
    }

    /// Edge balancing of an aggregating task whose own and aggregated entries are both pending
    /// doesn't invalidate the readers of the new upper, which already sees the collectible from
    /// another inner task.
    #[tokio::test(flavor = "multi_thread")]
    async fn new_inner_edge_with_own_and_aggregated_pending_changes() {
        let tt = setup_with_data(
            &[(1, UPPER), (2, FOLLOWER), (3, FOLLOWER + 1), (READER, 0)],
            false,
        );
        run(&tt, [add(1, 2), add(3, 2)]);
        set_dirty(&tt, 2, true);
        {
            let mut ctx = ExecuteContext::new(&tt);
            let mut task = ctx.task(id(2), TaskDataCategory::All);
            let _ = task.update_collectibles_positive_crossing(collectible(), 1);
            task.update_aggregated_collectibles(collectible(), |_| Some(1));
            let _ = task.update_pending_collectibles_count(collectible(), 2);
        }
        {
            // Another inner task of 1 contributes the collectible already.
            let mut ctx = ExecuteContext::new(&tt);
            let mut task = ctx.task(id(1), TaskDataCategory::All);
            task.update_aggregated_collectibles(collectible(), |_| Some(1));
        }
        add_reader(&tt, 1);

        // Still aggregating, but lower than 1, so the follower edge becomes an inner edge.
        set_aggregation_number(&tt, 2, UPPER / 2);
        run(&tt, [balance(1, 2)]);
        assert_eq!(uppers(&tt, 2), vec![(id(1), 1), (id(3), 1)]);
        assert_eq!(aggregated(&tt, 1), 1);
        assert!(
            !reader_is_dirty(&tt),
            "the unpublished collectible must not invalidate the reader"
        );
    }

    /// A clean flush nets the update's changes with the pending ones: one non-zero entry per
    /// collectible.
    #[tokio::test(flavor = "multi_thread")]
    async fn clean_flush_combines_update_and_pending_changes() {
        let tt = setup_with_data(&[(1, UPPER), (2, INNER)], false);
        run(&tt, [add(1, 2)]);
        let other = other_collectible();
        let third = CollectibleRef {
            cell: CellRef {
                task: id(1002),
                ..collectible().cell
            },
            ..collectible()
        };
        let mut ctx = ExecuteContext::new(&tt);
        let mut task = ctx.task(id(2), TaskDataCategory::All);
        let _ = task.update_pending_collectibles_count(collectible(), 1);
        let _ = task.update_pending_collectibles_count(other, 1);
        let mut update = AggregatedDataUpdate::new()
            .collectibles_update(smallvec![(collectible(), -1), (third, 1)]);
        stage_outgoing_collectibles(&mut task, &mut update);
        let mut update = update.collectibles_update;
        update.sort_by_key(|(collectible, _)| collectible.cell.task);
        assert_eq!(update.as_slice(), [(other, 1), (third, 1)]);
        assert!(task.is_pending_collectibles_empty());
    }

    fn other_collectible() -> CollectibleRef {
        CollectibleRef {
            cell: CellRef {
                task: id(1001),
                ..collectible().cell
            },
            ..collectible()
        }
    }

    fn check(tt: &TurboTasks<TurboTasksBackend>, task: u32) -> Result<(), String> {
        let mut ctx = ExecuteContext::new(tt);
        check_pending_collectibles_invariant(&mut ctx, id(task))
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn invariant_check_accepts_pending_changes_of_dirty_tasks() {
        let tt = setup_with_data(&[(1, UPPER), (2, INNER)], false);
        run(&tt, [add(1, 2)]);
        set_dirty(&tt, 2, true);
        emit(&tt, 2, 1);
        assert_eq!(pending(&tt, 2), 1);
        assert_eq!(check(&tt, 2), Ok(()));
        set_dirty(&tt, 2, false);
        assert_eq!(check(&tt, 2), Ok(()));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn invariant_check_reports_pending_changes_of_clean_tasks() {
        let tt = setup_with_data(&[(1, UPPER), (2, INNER)], false);
        run(&tt, [add(1, 2)]);
        {
            let mut ctx = ExecuteContext::new(&tt);
            let mut task = ctx.task(id(2), TaskDataCategory::Meta);
            let _ = task.update_pending_collectibles_count(collectible(), 1);
        }
        let error = check(&tt, 2).unwrap_err();
        assert!(error.contains("is not dirty"), "{error}");
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn invariant_check_reports_pending_changes_missing_in_upper() {
        let tt = setup_with_data(&[(1, UPPER), (2, INNER)], false);
        run(&tt, [add(1, 2)]);
        {
            // Dirty and pending, but the dirty state was never sent to the upper.
            let mut ctx = ExecuteContext::new(&tt);
            let mut task = ctx.task(id(2), TaskDataCategory::All);
            task.set_dirty(Dirtyness::Dirty {
                parent_priority: TaskPriority::leaf(),
                #[cfg(feature = "task_dirty_cause")]
                cause: turbo_tasks::TaskDirtyCause::InitialDirty,
            });
            let _ = task.update_pending_collectibles_count(collectible(), 1);
        }
        let error = check(&tt, 2).unwrap_err();
        assert!(error.contains("not a dirty container"), "{error}");
    }
}

/// Deterministic tests of the deferred removal queue: within one queue, edge removals are
/// processed after additions and balancing.
#[cfg(test)]
mod deferred_removal_tests {
    use turbo_tasks::{TaskId, TurboTasks};

    use super::{
        AggregationUpdateJob, AggregationUpdateQueue,
        follower_debt_tests::{
            FOLLOWER, INNER, UPPER, add, aggregated, balance, collectible, followers, id, remove,
            run, setup_with_data, uppers,
        },
    };
    use crate::backend::{
        TaskDataCategory, TurboTasksBackend, operation::ExecuteContext,
        storage_schema::TaskStorageAccessors,
    };

    /// A task that read the collectibles of an upper, so it is invalidated when they change.
    const READER: u32 = 999;
    /// A leaf below `INNER` tasks.
    const LEAF: u32 = 1;

    /// Lets `task` emit the test collectible.
    fn emit(tt: &TurboTasks<TurboTasksBackend>, task: u32) {
        let mut ctx = ExecuteContext::new(tt);
        let mut task = ctx.task(id(task), TaskDataCategory::All);
        let _ = task.update_collectibles_positive_crossing(collectible(), 1);
    }

    /// Registers `READER` as a dependent of the collectibles of `upper`.
    fn add_reader(tt: &TurboTasks<TurboTasksBackend>, upper: u32) {
        let mut ctx = ExecuteContext::new(tt);
        let mut task = ctx.task(id(upper), TaskDataCategory::All);
        let _ = task.add_collectibles_dependents((collectible().collectible_type, id(READER)));
    }

    /// Whether `READER` was invalidated.
    fn reader_is_dirty(tt: &TurboTasks<TurboTasksBackend>) -> bool {
        let mut ctx = ExecuteContext::new(tt);
        let task = ctx.task(id(READER), TaskDataCategory::All);
        task.get_dirty().is_some()
    }

    /// Runs `jobs` in one queue, calling `check` after every step.
    fn run_stepwise(
        tt: &TurboTasks<TurboTasksBackend>,
        jobs: impl IntoIterator<Item = AggregationUpdateJob>,
        mut check: impl FnMut(&AggregationUpdateQueue),
    ) {
        let mut ctx = ExecuteContext::new(tt);
        let mut queue = AggregationUpdateQueue::new_without_optimizations();
        queue.extend(jobs);
        while !queue.process(&mut ctx) {
            check(&queue);
        }
        assert!(queue.is_empty());
    }

    fn is_removal_of(job: &AggregationUpdateJob, upper: u32, follower: u32) -> bool {
        matches!(
            job,
            AggregationUpdateJob::InnerOfUpperLostFollowers { upper_id, lost_follower_ids }
                if *upper_id == id(upper) && lost_follower_ids[..] == [id(follower)]
        )
    }

    /// Removing and re-adding an edge in one queue keeps the data in the upper the whole time.
    #[tokio::test(flavor = "multi_thread")]
    async fn same_edge_replacement_keeps_data() {
        let tt = setup_with_data(&[(1, UPPER), (2, INNER), (READER, 0)], false);
        emit(&tt, 2);
        run(&tt, [add(1, 2)]);
        add_reader(&tt, 1);
        assert_eq!(aggregated(&tt, 1), 1);

        run_stepwise(&tt, [remove(1, 2), add(1, 2)], |_| {
            assert_eq!(aggregated(&tt, 1), 1, "the data must never be removed");
        });

        assert_eq!(uppers(&tt, 2), vec![(id(1), 1)]);
        assert!(!reader_is_dirty(&tt), "the reader must not be invalidated");
        tt.backend().verify_aggregation_edges();
    }

    /// Moving a task from one inner task of an upper to another in one queue keeps its collectible
    /// in the upper the whole time.
    #[tokio::test(flavor = "multi_thread")]
    async fn moved_shared_descendant_keeps_collectible() {
        // Tasks 2 and 3 are aggregating inner tasks of task 1, task 4 is a leaf.
        let tt = setup_with_data(
            &[(1, UPPER), (2, 50), (3, 50), (4, LEAF), (READER, 0)],
            false,
        );
        emit(&tt, 4);
        run(&tt, [add(1, 2), add(1, 3), add(2, 4)]);
        add_reader(&tt, 1);
        assert_eq!(aggregated(&tt, 1), 1);

        run_stepwise(&tt, [remove(2, 4), add(3, 4)], |_| {
            assert!(
                aggregated(&tt, 1) > 0,
                "the collectible must never be missing"
            );
        });

        assert_eq!(uppers(&tt, 4), vec![(id(3), 1)]);
        assert_eq!(aggregated(&tt, 2), 0);
        assert_eq!(aggregated(&tt, 3), 1);
        assert_eq!(aggregated(&tt, 1), 1);
        assert!(!reader_is_dirty(&tt), "the reader must not be invalidated");
        tt.backend().verify_aggregation_edges();
    }

    /// A removal without a matching addition still removes the data and invalidates the reader.
    #[tokio::test(flavor = "multi_thread")]
    async fn genuine_loss_still_removes_and_invalidates() {
        let tt = setup_with_data(&[(1, UPPER), (2, INNER), (READER, 0)], false);
        emit(&tt, 2);
        run(&tt, [add(1, 2)]);
        add_reader(&tt, 1);

        run_stepwise(&tt, [remove(1, 2)], |_| {});

        assert_eq!(aggregated(&tt, 1), 0);
        assert!(reader_is_dirty(&tt), "the reader must be invalidated");
        assert_eq!(uppers(&tt, 2), vec![]);
        tt.backend().verify_aggregation_edges();
    }

    /// A collectibles dependent that the queue invalidates is held back until the queue is
    /// drained, so it can't start while the queue still propagates dirty state.
    #[tokio::test(flavor = "multi_thread")]
    async fn collectibles_invalidation_is_scheduled_after_drain() {
        let tt = setup_with_data(&[(1, UPPER), (2, INNER), (READER, 0)], false);
        emit(&tt, 2);
        run(&tt, [add(1, 2)]);
        add_reader(&tt, 1);
        {
            // Only active tasks are scheduled when they are invalidated.
            let mut ctx = ExecuteContext::new(&tt);
            let mut reader = ctx.task(id(READER), TaskDataCategory::All);
            reader.set_active_count(1);
        }

        let mut ctx = ExecuteContext::new(&tt);
        let mut queue = AggregationUpdateQueue::new_without_optimizations();
        queue.extend([remove(1, 2)]);
        let mut held_back = false;
        while !queue.process(&mut ctx) {
            if queue
                .invalidated_tasks
                .iter()
                .any(|&(task_id, _)| task_id == id(READER))
            {
                held_back = true;
                assert!(
                    !queue.is_empty(),
                    "held back tasks keep the queue non-empty"
                );
            }
        }
        assert!(held_back, "the reader must be held back during the drain");
        let to_schedule = queue.execute_without_scheduling(&mut ctx);
        assert_eq!(
            to_schedule
                .iter()
                .map(|&(task_id, _)| task_id)
                .collect::<Vec<_>>(),
            vec![id(READER)]
        );
        assert!(queue.is_empty());
        drop(ctx);
        assert!(reader_is_dirty(&tt), "the reader must be invalidated");
    }

    /// A removal is only processed when no job, aggregation number update or balancing is pending.
    #[tokio::test(flavor = "multi_thread")]
    async fn removal_waits_for_jobs_and_balance() {
        let tt = setup_with_data(&[(1, UPPER), (2, INNER), (3, INNER)], true);
        run(&tt, [add(1, 2)]);

        let mut ctx = ExecuteContext::new(&tt);
        let mut queue = AggregationUpdateQueue::new_without_optimizations();
        queue.extend([remove(1, 2), add(1, 3), balance(1, 3)]);
        queue.push(AggregationUpdateJob::UpdateAggregationNumber {
            task_id: id(3),
            base_aggregation_number: INNER,
            distance: None,
        });
        assert_eq!(queue.removal_jobs.len(), 1);
        assert_eq!(queue.jobs.len(), 1);
        loop {
            let others_pending = !queue.jobs.is_empty()
                || !queue.aggregation_number_updates.is_empty()
                || !queue.balance_queue.is_empty();
            let removals = queue.removal_jobs.len();
            if queue.process(&mut ctx) {
                break;
            }
            if queue.removal_jobs.len() < removals {
                assert!(
                    !others_pending,
                    "removal processed while other work was pending"
                );
            }
        }
        drop(ctx);

        assert_eq!(uppers(&tt, 2), vec![]);
        assert_eq!(uppers(&tt, 3), vec![(id(1), 1)]);
        tt.backend().verify_aggregation_edges();
    }

    /// Work generated by a removal runs with its normal priority before the next removal, and
    /// removals generated by it are queued after the pending ones.
    #[tokio::test(flavor = "multi_thread")]
    async fn removal_generated_work_runs_before_next_removal() {
        // Task 5 is a root above task 1. Task 3 is a follower of the aggregating task 2, so
        // removing the inner edge 1 -> 2 also removes 3 from 1. Only task 2 emits, so removing it
        // changes the data of task 1 and that change propagates to task 5.
        let tt = setup_with_data(
            &[(5, u32::MAX), (1, UPPER), (2, 50), (3, 60), (4, INNER)],
            false,
        );
        emit(&tt, 2);
        run(&tt, [add(5, 1), add(1, 2), add(2, 3), add(1, 4)]);
        assert_eq!(followers(&tt, 2), vec![(id(3), 1)]);
        assert_eq!(uppers(&tt, 3), vec![(id(1), 1)]);

        let mut ctx = ExecuteContext::new(&tt);
        let mut queue = AggregationUpdateQueue::new_without_optimizations();
        queue.extend([remove(1, 2), remove(1, 4)]);
        assert!(!queue.process(&mut ctx));
        // The data update for task 5 is a normal job, processed next.
        assert!(matches!(
            queue.jobs.front().map(|item| &item.job),
            Some(AggregationUpdateJob::AggregatedDataUpdate(_))
        ));
        // The removal of the follower of task 2 is queued after the pending removal.
        assert_eq!(queue.removal_jobs.len(), 2);
        assert!(is_removal_of(&queue.removal_jobs[0].job, 1, 4));
        assert!(is_removal_of(&queue.removal_jobs[1].job, 1, 3));
        assert!(!queue.process(&mut ctx));
        assert_eq!(queue.removal_jobs.len(), 2, "the data update runs first");
        queue.execute(&mut ctx);
        drop(ctx);

        assert_eq!(uppers(&tt, 2), vec![]);
        assert_eq!(uppers(&tt, 3), vec![]);
        assert_eq!(followers(&tt, 2), vec![(id(3), 1)]);
        assert_eq!(uppers(&tt, 4), vec![]);
        tt.backend().verify_aggregation_edges();
    }

    /// GC runs removals while balancing is deferred: all removals are processed, but no balance
    /// edge, neither a pending one nor one pushed by a removal.
    #[tokio::test(flavor = "multi_thread")]
    async fn execute_until_rebalance_drains_removals_but_not_balancing() {
        // No data, as the simulated inner edge below has no data either.
        let tt = setup_with_data(&[(1, UPPER), (2, INNER), (3, FOLLOWER)], false);
        run(&tt, [add(1, 2)]);

        let mut ctx = ExecuteContext::new(&tt);
        let mut queue = AggregationUpdateQueue::new_without_optimizations();
        // As if a concurrent addition added the inner edge after the removal recorded debt.
        queue.before_debt_recheck = Some(Box::new(|ctx| {
            let mut task = ctx.task(id(3), TaskDataCategory::All);
            task.update_upper(id(1), |_| Some(1));
        }));
        queue.extend([balance(1, 2), remove(1, 3)]);
        let mut balance_edges = queue.execute_until_rebalance(&mut ctx);
        assert!(queue.is_empty());
        drop(ctx);

        balance_edges.sort();
        let expected: Vec<(TaskId, TaskId)> = vec![(id(1), id(2)), (id(1), id(3))];
        assert_eq!(balance_edges, expected);
        // The split edge is not netted yet: no balancing ran.
        assert_eq!(followers(&tt, 1), vec![(id(3), -1)]);
        assert_eq!(uppers(&tt, 3), vec![(id(1), 1)]);

        let mut ctx = ExecuteContext::new(&tt);
        let mut queue = AggregationUpdateQueue::new_without_optimizations();
        queue.extend_balance_edges(balance_edges, &mut ctx);
        queue.execute(&mut ctx);
        drop(ctx);
        assert_eq!(followers(&tt, 1), vec![]);
        assert_eq!(uppers(&tt, 3), vec![]);
        tt.backend().verify_aggregation_edges();
    }
}

/// Microbenchmark of the aggregation update queue for removals and additions of the same edges.
/// Uses criterion, but runs as an ignored test because it needs crate internals:
///
/// ```bash
/// cargo test -p turbo-tasks-backend --release --lib -- --ignored --nocapture \
///   aggregation_update::overtake_benchmark
/// ```
///
/// Set `CRITERION_SAVE_BASELINE` or `CRITERION_BASELINE` to save or compare against a baseline.
#[cfg(all(test, not(target_family = "wasm")))]
mod overtake_benchmark {
    use std::time::{Duration, Instant};

    use criterion::{BenchmarkId, Criterion};

    use super::follower_debt_tests::{
        FOLLOWER, INNER, UPPER, add, followers, remove, run, setup, uppers,
    };

    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "benchmark"]
    async fn removal_overtakes_addition() {
        let mut criterion = Criterion::default()
            .sample_size(20)
            .warm_up_time(Duration::from_secs(1))
            .measurement_time(Duration::from_secs(5));
        if let Ok(baseline) = std::env::var("CRITERION_SAVE_BASELINE") {
            criterion = criterion.save_baseline(baseline);
        } else if let Ok(baseline) = std::env::var("CRITERION_BASELINE") {
            criterion = criterion.retain_baseline(baseline, false);
        }
        let mut group = criterion.benchmark_group("aggregation_update_queue");
        const EDGES: u32 = 32;
        // Task 1 is the upper, half of the followers are inner tasks, half follower tasks.
        let tasks: Vec<(u32, u32)> = std::iter::once((1, UPPER))
            .chain((0..EDGES).map(|i| (i + 2, if i % 2 == 0 { INNER } else { FOLLOWER })))
            .collect();
        let tt = setup(&tasks);
        let adds = || (0..EDGES).map(|i| add(1, i + 2));
        let removes = || (0..EDGES).map(|i| remove(1, i + 2));
        let assert_empty = || {
            assert!(followers(&tt, 1).is_empty());
            for i in 0..EDGES {
                assert!(uppers(&tt, i + 2).is_empty());
            }
        };
        // Additions, followed by their removals
        group.bench_function(BenchmarkId::new("ordered", EDGES), |b| {
            b.iter(|| run(&tt, adds().chain(removes())))
        });
        assert_empty();
        // Only the timing of the additions of `ordered`
        group.bench_function(BenchmarkId::new("ordered_additions", EDGES), |b| {
            b.iter_custom(|iters| {
                let mut total = Duration::ZERO;
                for _ in 0..iters {
                    let start = Instant::now();
                    run(&tt, adds());
                    total += start.elapsed();
                    run(&tt, removes());
                }
                total
            })
        });
        assert_empty();
        // Only the timing of the removals of `ordered`
        group.bench_function(BenchmarkId::new("ordered_removals", EDGES), |b| {
            b.iter_custom(|iters| {
                let mut total = Duration::ZERO;
                for _ in 0..iters {
                    run(&tt, adds());
                    let start = Instant::now();
                    run(&tt, removes());
                    total += start.elapsed();
                }
                total
            })
        });
        assert_empty();
        // Removals that are processed before their additions. They are in separate queues, as
        // removals in one queue wait for the additions.
        group.bench_function(BenchmarkId::new("overtake", EDGES), |b| {
            b.iter(|| {
                run(&tt, removes());
                run(&tt, adds());
            })
        });
        assert_empty();
        // Existing edges that are removed and added again in one queue
        run(&tt, adds());
        group.bench_function(BenchmarkId::new("replace", EDGES), |b| {
            b.iter(|| run(&tt, removes().chain(adds())))
        });
        run(&tt, removes());
        assert_empty();
        group.finish();
    }

    /// Prints the work done by the queue for existing edges that are removed and added again in
    /// one queue, with a reader of the collectibles of the upper. Only the followers emit the
    /// collectible, so it disappears from the upper when all edges are gone. Run with:
    ///
    /// ```bash
    /// cargo test -p turbo-tasks-backend --lib --features trace_aggregation_update_stats -- \
    ///   --ignored --nocapture aggregation_update::overtake_benchmark::replace_work
    /// ```
    #[cfg(feature = "trace_aggregation_update_stats")]
    #[tokio::test(flavor = "multi_thread")]
    #[ignore = "prints work counts"]
    async fn replace_work() {
        use crate::backend::{
            TaskDataCategory,
            operation::{AggregationUpdateQueue, ExecuteContext},
            storage_schema::TaskStorageAccessors,
        };
        const EDGES: u32 = 32;
        const READER: u32 = 999;
        let tasks: Vec<(u32, u32)> = std::iter::once((1, UPPER))
            .chain((0..EDGES).map(|i| (i + 2, if i % 2 == 0 { INNER } else { FOLLOWER })))
            .chain(std::iter::once((READER, 0)))
            .collect();
        let tt = super::follower_debt_tests::setup_with_data(&tasks, false);
        {
            let mut ctx = ExecuteContext::new(&tt);
            for i in 0..EDGES {
                let mut task =
                    ctx.task(super::follower_debt_tests::id(i + 2), TaskDataCategory::All);
                let _ = task.update_collectibles_positive_crossing(
                    super::follower_debt_tests::collectible(),
                    1,
                );
            }
        }
        run(&tt, (0..EDGES).map(|i| add(1, i + 2)));
        {
            let mut ctx = ExecuteContext::new(&tt);
            let mut task = ctx.task(super::follower_debt_tests::id(1), TaskDataCategory::All);
            let _ = task.add_collectibles_dependents((
                super::follower_debt_tests::collectible().collectible_type,
                super::follower_debt_tests::id(READER),
            ));
        }
        let mut ctx = ExecuteContext::new(&tt);
        let mut queue = AggregationUpdateQueue::new_without_optimizations();
        queue.extend((0..EDGES).map(|i| remove(1, i + 2)));
        queue.extend((0..EDGES).map(|i| add(1, i + 2)));
        queue.execute(&mut ctx);
        eprintln!("replace_work {:#?}", queue.stats);
    }
}

/// Tests of partially strongly consistent reads: an eventually consistent read of the output of an
/// aggregating task waits until the aggregated subgraph of the task is clean.
#[cfg(test)]
mod partially_consistent_read_tests {
    use std::time::Duration;

    use turbo_tasks::{
        RawVc, ReadOutcome, ReadOutputOptions, TaskExecutionReason, TaskPriority, TurboTasks,
        event::{EventDescription, EventListener},
    };

    use super::{
        AggregationUpdateQueue, LEAF_NUMBER,
        follower_debt_tests::{INNER, UPPER, add, id, run, setup_with_data},
    };
    use crate::{
        backend::{
            TaskDataCategory, TurboTasksBackend,
            operation::ExecuteContext,
            storage_schema::{ActivenessAccessors, TaskStorageAccessors},
        },
        data::{Dirtyness, InProgressState, OutputValue},
    };

    /// The aggregating task that is read.
    const READ: u32 = 1;
    /// An inner task of `READ`.
    const CHILD: u32 = 2;
    /// The task the output of `READ` points to.
    const OUTPUT: u32 = 50;

    fn set_dirty(tt: &TurboTasks<TurboTasksBackend>, task: u32, dirty: bool) {
        let mut ctx = ExecuteContext::new(tt);
        let job = {
            let mut task = ctx.task(id(task), TaskDataCategory::All);
            task.update_dirty_state(dirty.then_some(Dirtyness::Dirty {
                parent_priority: TaskPriority::leaf(),
                #[cfg(feature = "task_dirty_cause")]
                cause: turbo_tasks::TaskDirtyCause::InitialDirty,
            }))
        };
        if let Some(job) = job {
            let mut queue = AggregationUpdateQueue::new_without_optimizations();
            queue.push(job);
            queue.execute(&mut ctx);
        }
    }

    fn set_output(tt: &TurboTasks<TurboTasksBackend>, task: u32) {
        let mut ctx = ExecuteContext::new(tt);
        let mut task = ctx.task(id(task), TaskDataCategory::All);
        let _ = task.set_output(OutputValue::Output(id(OUTPUT)));
    }

    /// Adds an `ActivenessState` to `task`, so a read that waits for it doesn't schedule anything.
    fn make_active(tt: &TurboTasks<TurboTasksBackend>, task: u32) {
        let mut ctx = ExecuteContext::new(tt);
        let mut task_guard = ctx.task(id(task), TaskDataCategory::All);
        let _ = task_guard.activeness_state_mut_or_insert(id(task));
    }

    fn has_activeness_state(tt: &TurboTasks<TurboTasksBackend>, task: u32) -> bool {
        let mut ctx = ExecuteContext::new(tt);
        let task = ctx.task(id(task), TaskDataCategory::All);
        task.get_activeness_state().is_some()
    }

    fn is_active_until_clean(tt: &TurboTasks<TurboTasksBackend>, task: u32) -> bool {
        let mut ctx = ExecuteContext::new(tt);
        let task = ctx.task(id(task), TaskDataCategory::All);
        task.is_active_until_clean()
    }

    /// Marks `task` as already scheduled, so activating its subgraph doesn't schedule it again.
    /// The tasks of these tests have no task type and can't be executed.
    fn mark_scheduled(tt: &TurboTasks<TurboTasksBackend>, task: u32) {
        let mut ctx = ExecuteContext::new(tt);
        let mut task = ctx.task(id(task), TaskDataCategory::All);
        let _ = task.set_in_progress(InProgressState::new_scheduled(
            TaskExecutionReason::Invalidated,
            EventDescription::new(|| || "test task".to_string()),
        ));
    }

    fn read(tt: &TurboTasks<TurboTasksBackend>, task: u32) -> ReadOutcome<RawVc> {
        tt.backend()
            .try_read_task_output(id(task), None, ReadOutputOptions::default(), tt)
            .unwrap()
    }

    fn expect_value(outcome: ReadOutcome<RawVc>) {
        let ReadOutcome::Value(vc) = outcome else {
            panic!("expected the read to return the output");
        };
        assert_eq!(vc, RawVc::task_output(id(OUTPUT)));
    }

    fn expect_waiting(outcome: ReadOutcome<RawVc>) -> EventListener {
        match outcome {
            ReadOutcome::InProgress(listener) => listener,
            ReadOutcome::Value(_) => {
                panic!("expected the read to wait, but it returned the output")
            }
            ReadOutcome::Scheduled(_) => panic!("expected the read to wait, but it was scheduled"),
        }
    }

    /// `READ` (aggregating) with the inner task `CHILD`. Both have no in-progress state.
    fn setup(read_aggregation_number: u32) -> std::sync::Arc<TurboTasks<TurboTasksBackend>> {
        let tt = setup_with_data(
            &[(READ, read_aggregation_number), (CHILD, INNER), (OUTPUT, 0)],
            false,
        );
        run(&tt, [add(READ, CHILD)]);
        set_output(&tt, READ);
        tt
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn waits_for_dirty_inner_subgraph() {
        let tt = setup(UPPER);
        make_active(&tt, READ);
        mark_scheduled(&tt, CHILD);
        set_dirty(&tt, CHILD, true);

        let listener = expect_waiting(read(&tt, READ));

        set_dirty(&tt, CHILD, false);
        tokio::time::timeout(Duration::from_secs(10), listener)
            .await
            .expect("the read is notified when the subgraph becomes clean");
        expect_value(read(&tt, READ));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn waits_for_dirty_task_itself() {
        let tt = setup(UPPER);
        make_active(&tt, READ);
        set_dirty(&tt, READ, true);

        let listener = expect_waiting(read(&tt, READ));

        set_dirty(&tt, READ, false);
        tokio::time::timeout(Duration::from_secs(10), listener)
            .await
            .expect("the read is notified when the task becomes clean");
        expect_value(read(&tt, READ));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn clean_aggregating_task_returns_output() {
        let tt = setup(UPPER);
        expect_value(read(&tt, READ));
        assert!(!has_activeness_state(&tt, READ));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn leaf_task_stays_eventually_consistent() {
        let tt = setup(LEAF_NUMBER - 1);
        set_dirty(&tt, READ, true);
        expect_value(read(&tt, READ));
        assert!(!has_activeness_state(&tt, READ));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn inactive_dirty_subgraph_is_activated() {
        let tt = setup(UPPER);
        mark_scheduled(&tt, CHILD);
        set_dirty(&tt, CHILD, true);
        assert!(!has_activeness_state(&tt, READ));

        let _listener = expect_waiting(read(&tt, READ));

        // Like a strongly consistent read, the read keeps the subgraph active until it's clean.
        assert!(is_active_until_clean(&tt, READ));
    }
}
