//! Garbage collection for the persistent backend.
//!
//! GC identifies and tears down tasks that have no reverse references using the `parent_count` and
//! `transient_ref_count`. Tasks are marked `deleted` and then have their outgoing edges teared down
//! recursively.
//!
//! A collected task also has its cell data released immediately to deliver immediate memory wins.
//!
//! The pass runs under the coordinator's exclusion phase (see
//! [`SnapshotCoordinator::begin_exclusion`](crate::backend::snapshot_coordinator)), which excludes
//! normal operations. That exclusion is what lets a pass edit the graph without racing a mutation
//! that could resurrect a task mid-collect, and hand its decisions straight to persistence: the
//! same guard stays held across the snapshot that writes the tombstones.
//!
//! A pass has two phases: a fully parallel, unbounded job pool that tears down garbage, followed by
//! a single scan that classifies GC roots once the graph is quiescent (see
//! [`TurboTasksBackend::gc_collect`]).

use std::{
    cell::RefCell,
    fmt::Display,
    mem::take,
    ops::ControlFlow,
    sync::atomic::{AtomicBool, Ordering},
    time::{Duration, Instant, SystemTime, UNIX_EPOCH},
};

use bincode::{Decode, Encode};
use rustc_hash::{FxHashMap, FxHashSet};
use turbo_tasks::{
    TaskId, TurboTasks,
    scope_unbounded::{Scope, scope_unbounded_with},
};

use crate::{
    backend::{
        TurboTasksBackend,
        operation::{
            AggregationUpdateQueue, ExecuteContext, capture_all_edges,
            cleanup_old_edges_deletions_only,
        },
        snapshot_coordinator::SnapshotPhase,
        storage::TaskDataCategory,
        storage_schema::TaskStorageAccessors,
    },
    backing_storage::SnapshotItem,
};

/// How long a recorded GC root may go without a session-only pin before it ages out.
/// Default to 3 days so that a root that is at least occasionally used can survive a weekend.
///
/// Most roots are parentless tasks that get an automatic, unbalanced session-only pin (e.g. a
/// top-level operation connected from outside any task). That pin is never released within the
/// session and is gone in the next one, so pins alone can't tell us when a root is no longer
/// wanted. Without a TTL, a root that survived one session could survive indefinitely.
///
/// So once a task is recorded as a root it stays a root, protected from collection, until it ages
/// out: the first pass that finds it without a session-only pin starts its stale clock (this can
/// be in the same session that released it), a later pin resets it, and the first pass after the
/// TTL has elapsed removes it from the roots map and queues it for the normal collectibility check.
/// A root that still has persistent parents then simply isn't collected. This is intentionally
/// coarse.
pub(crate) const DEFAULT_GC_ROOT_TTL: Duration = Duration::from_secs(3 * 24 * 60 * 60);

/// How long a recorded GC root has gone without a session-only pin, as stored in the persisted
/// roots map.
#[derive(Encode, Decode, Clone, Copy, PartialEq, Eq, Debug)]
pub enum TtlCounter {
    /// Pinned, or found as a root, by the most recent pass.
    MostRecent,
    /// System time millis at which a pass first found this root without a session-only pin.
    FirstStale(#[bincode(fixint)] u64),
}

/// The maximum number of candidates in one [`GcJob::Collect`].
///
/// Candidates are restored from persistent storage with one batched read per batch, which is much
/// cheaper per task than a read per task. A batch is one job, so a larger batch also means less
/// parallelism for small cascades.
const GC_BATCH_SIZE: usize = 128;

/// One unit of GC work.
enum GcJob {
    /// Scan one shard of the resident map (by index) and enqueue its candidates in batches as
    /// [`GcJob::Collect`].
    ScanShard(usize),
    /// Collect a batch of at most [`GC_BATCH_SIZE`] tasks.
    Collect(Vec<TaskId>),
}

/// Buffers task ids and spawns them as [`GcJob::Collect`] batches of [`GC_BATCH_SIZE`].
struct GcBatcher<'a, 's, R> {
    spawner: &'a Scope<'s, GcJob, R>,
    batch: RefCell<Vec<TaskId>>,
}

impl<'a, 's, R: Send> GcBatcher<'a, 's, R> {
    fn new(spawner: &'a Scope<'s, GcJob, R>) -> Self {
        Self {
            spawner,
            batch: RefCell::new(Vec::new()),
        }
    }

    fn push(&self, task_id: TaskId) {
        let mut batch = self.batch.borrow_mut();
        batch.push(task_id);
        if batch.len() >= GC_BATCH_SIZE {
            self.spawner.spawn(GcJob::Collect(take(&mut *batch)));
        }
    }

    /// Spawns the remaining partial batch.
    fn flush(self) {
        let batch = self.batch.into_inner();
        if !batch.is_empty() {
            self.spawner.spawn(GcJob::Collect(batch));
        }
    }
}

/// Decides when a GC pass should stop early because it is delaying real work.
struct GcBudget<'a> {
    phase: &'a SnapshotPhase<'a>,
    started: Instant,
    /// The minimum quantum of work this pass does before any interrupt is honoured.
    min_progress: Duration,
    /// Latched on the first trip.
    stopped: AtomicBool,
}

impl GcBudget<'_> {
    fn should_stop(&self) -> bool {
        // We only stop if someone is waiting and we have already run for at least our
        // `min_progress` To make querying the clock and phase cheaper we record it as a
        // durable decision.
        if self.stopped.load(Ordering::Relaxed) {
            return true;
        }
        if !self.phase.operations_waiting() {
            return false;
        }
        if self.started.elapsed() < self.min_progress {
            return false;
        }
        // If we get here then there is an operation waiting _and_ we have already executed for at
        // least our min_progress duration
        self.stopped.store(true, Ordering::Relaxed);
        true
    }

    fn was_interrupted(&self) -> bool {
        self.stopped.load(Ordering::Relaxed)
    }
}

/// Counters describing what one `TurboTasksBackend::gc_collect` pass did. Reported only; GC
/// never reads them back.
#[derive(Default)]
pub struct GcStats {
    /// Number of roots detected by the pass
    pub gc_roots: usize,
    /// Tasks collected (marked soft-deleted).
    pub collected: usize,
    /// Edges torn down across all collected tasks (children + forward-dependency reverse edges).
    pub edges_deleted: usize,
    /// Recorded roots that aged out past the TTL.
    pub aged_out_roots: usize,
}

/// What one `TurboTasksBackend::gc_collect` pass produced, as opposed to the [`GcStats`] it
/// reports. `deferred_balance_edges` is consumed before `gc_collect` returns; `interrupted`
/// outlives it, since the caller uses it to decide whether to abandon the persistence loop.
#[derive(Default)]
pub struct GcPassResult {
    /// Aggregation rebalance requests that were deferred from the main GC loop.
    deferred_balance_edges: FxHashSet<(TaskId, TaskId)>,
    /// The gc loop was interrupted by competing work.
    pub interrupted: bool,
}

impl Display for GcStats {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(
            f,
            "gc_roots = {gc_roots}, collected: {collected}, edges_deleted: {edges_deleted}, \
             aged_out_roots = {aged_out_roots}",
            gc_roots = self.gc_roots,
            collected = self.collected,
            edges_deleted = self.edges_deleted,
            aged_out_roots = self.aged_out_roots,
        )
    }
}

impl GcStats {
    fn merge(mut self, other: Self) -> Self {
        self.collected += other.collected;
        self.edges_deleted += other.edges_deleted;
        self.gc_roots += other.gc_roots;
        self.aged_out_roots += other.aged_out_roots;
        self
    }
}

impl GcPassResult {
    fn merge(mut self, mut other: Self) -> Self {
        // merge into the larger set and keep that one
        if other.deferred_balance_edges.len() > self.deferred_balance_edges.len() {
            std::mem::swap(
                &mut self.deferred_balance_edges,
                &mut other.deferred_balance_edges,
            );
        }
        self.deferred_balance_edges
            .extend(other.deferred_balance_edges);
        self.interrupted |= other.interrupted;
        self
    }
}

impl TurboTasksBackend {
    /// Collect all garbage from the task-cache
    ///
    /// `phase` is the held exclusion; it is the caller's proof that no operation is running, which
    /// is what makes it safe to mutate the graph here.
    ///
    /// `interruptible` controls whether we should abandon GC if other tasks are waiting to run.
    /// Abandonment is controlled by [`GcBudget`] which ensures we can make a minimum amount of
    /// progress even under load.
    ///
    /// Returns the [`GcStats`] and [`GcPassResult`] for the pass, and the new roots to persist if
    /// any
    pub(crate) fn gc_collect(
        &self,
        turbo_tasks: &TurboTasks<TurboTasksBackend>,
        phase: &SnapshotPhase<'_>,
        interruptible: bool,
    ) -> (GcStats, GcPassResult, Option<Vec<(TaskId, TtlCounter)>>) {
        // Record the time at the beginning of the loop to have a consistent timestamp for the roots
        let now = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);

        let mut roots = self
            .backing_storage
            .roots()
            .unwrap_or_else(|e| {
                self.backing_storage
                    .panic_on_read_error("reading gc roots should not fail", e)
            })
            .into_iter()
            .collect::<FxHashMap<TaskId, TtlCounter>>();
        let roots_before = roots.clone();

        let aged_out = self.gc_roots_refresh_and_age_out(&mut roots, now);

        let aged_out_count = aged_out.len();
        // TODO(perf): recycle the task ids of collected tasks.
        let budget = if interruptible {
            Some(GcBudget {
                phase,
                started: Instant::now(),
                min_progress: self.gc_min_progress,
                stopped: AtomicBool::new(false),
            })
        } else {
            None
        };

        let (mut stats, mut result): (GcStats, GcPassResult) = scope_unbounded_with(
            // Start by scanning all shards and collecting the roots that aged out.
            (0..self.storage.shard_count()).map(GcJob::ScanShard).chain(
                aged_out
                    .chunks(GC_BATCH_SIZE)
                    .map(|batch| GcJob::Collect(batch.to_vec())),
            ),
            Default::default,
            |spawner, job, (stats, result): &mut (GcStats, GcPassResult)| {
                // Abort the gc loop if we are interrupted
                if let Some(budget) = &budget
                    && budget.should_stop()
                {
                    return ControlFlow::Break(());
                }
                let mut task_ids = match job {
                    GcJob::ScanShard(index) => {
                        let batcher = GcBatcher::new(spawner);
                        self.storage
                            .gc_scan_shard(index, |task_id| batcher.push(task_id));
                        batcher.flush();
                        return ControlFlow::Continue(());
                    }
                    GcJob::Collect(task_ids) => task_ids,
                };
                // A root in the map that has no pin is ambiguous: it may or may not be safe to
                // delete. Under our model a root shouldn't gain a proper (persistent) parent
                // anyway, so skip it: once a root, always a root, until it ages out (aged-out
                // roots were removed from the map above). Skipping here rather than only in the
                // shard scan also covers a root reached by a cascade.
                task_ids.retain(|task_id| !roots.contains_key(task_id));
                // A cascade can report a task more than once (e.g. once per ref count that
                // reaches zero).
                task_ids.sort_unstable();
                task_ids.dedup();
                if task_ids.is_empty() {
                    return ControlFlow::Continue(());
                }
                // Tasks that may have become collectible by tearing down the edges of this batch
                // are collected in later batches.
                let batcher = GcBatcher::new(spawner);
                let collector = |child_id| batcher.push(child_id);
                let mut ctx = ExecuteContext::new_for_gc(turbo_tasks, phase, &collector);
                let flow =
                    self.gc_collect_batch(&mut ctx, &task_ids, budget.as_ref(), stats, result);
                drop(ctx);
                batcher.flush();
                flow
            },
            |(stats, result), (other_stats, other_result)| {
                (stats.merge(other_stats), result.merge(other_result))
            },
        );

        // Process the rebalance requests now that deletion work is done
        // Do this before computing roots so all uppers are settled
        let deferred = std::mem::take(&mut result.deferred_balance_edges);
        if !deferred.is_empty() {
            let noop_collector = |_task_id| {};
            let mut ctx = ExecuteContext::new_for_gc(turbo_tasks, phase, &noop_collector);
            let mut queue = AggregationUpdateQueue::new();
            queue.extend_balance_edges(deferred, &mut ctx);
            queue.execute(&mut ctx);
        }

        // Collect all active roots
        // We don't do this in the GC pass because a task detected as a root 'early' might become a
        // non-root later due to other operations (e.g. it might get promoted to a live aggregation
        // root).
        for id in self.storage.gc_scan_roots() {
            roots.insert(id, TtlCounter::MostRecent);
        }

        stats.gc_roots = roots.len();
        stats.aged_out_roots = aged_out_count;
        result.interrupted = budget
            .as_ref()
            .is_some_and(|budget| budget.was_interrupted());

        // Only persist the roots map if it actually changed
        let roots_to_persist: Option<Vec<_>> =
            (roots != roots_before).then(|| roots.into_iter().collect());
        (stats, result, roots_to_persist)
    }

    /// Collects one batch of candidates: restores them from persistent storage with batched reads,
    /// then collects each task that is still collectible.
    ///
    /// The budget is checked before each task, so an interrupt is honoured within one task's work.
    /// The rest of an interrupted batch stays collectible for a later pass.
    fn gc_collect_batch(
        &self,
        ctx: &mut ExecuteContext<'_>,
        task_ids: &[TaskId],
        budget: Option<&GcBudget<'_>>,
        stats: &mut GcStats,
        result: &mut GcPassResult,
    ) -> ControlFlow<()> {
        // `All` restores Data so `capture_all_edges` below can read the Data-category dependency
        // sets. The recheck itself only needs Meta.
        //
        // Only restore here: each task is opened (and collected) after the batch is restored,
        // never from within a `prepare_tasks_with_callback` callback. Such a callback can run
        // while the batch still holds restoring claims on other tasks of the batch, and tearing
        // down edges from it could wait on one of them forever.
        ctx.prepare_tasks(
            task_ids.iter().map(|&id| (id, TaskDataCategory::All)),
            "gc collect",
        );

        for &task_id in task_ids {
            if let Some(budget) = budget
                && budget.should_stop()
            {
                return ControlFlow::Break(());
            }
            let mut task = ctx.task(task_id, TaskDataCategory::All);
            // Recheck under the guard: the shard scan saw this task without holding it, and a
            // racing teardown can add uppers that temporarily remove collectibility. Such a
            // task is re-enqueued by a later pass.
            if !task.is_gc_collectible() {
                continue;
            }

            let old_edges = capture_all_edges(&task);
            // Drop the whole cell payload. This recovers most of the RAM while persistence
            // writes the tombstone.
            drop(task.take_cell_data());
            task.set_deleted(true);
            let task_type = task.get_persistent_task_type().cloned();
            drop(task); // drop the lock so edge cleanup can run
            // Remove the task_cache mapping now, so this deleted task cannot be found via a
            // task launch.
            // This must run after dropping the task lock: `get_or_create_task` takes
            // `task_cache` before `storage.map`.
            if let Some(task_type) = task_type {
                let removed_id = self
                    .storage
                    .task_cache
                    .remove(task_type.as_ref())
                    .map(|(_, id)| id);
                debug_assert!(
                    removed_id.is_none_or(|id| id == task_id),
                    "task_cache mapped the type of collected task {task_id} to another task: \
                     {removed_id:?}"
                );
            }
            stats.collected += 1;
            stats.edges_deleted += old_edges.len();
            // Delete outgoing edges but don't update the aggregation graph yet.
            // To avoid accidentally rebalancing on deleted tasks due to racing deletions,
            // we defer all rebalancing to the end
            let deferred = cleanup_old_edges_deletions_only(task_id, old_edges, ctx);
            result.deferred_balance_edges.extend(deferred.balance_edges);
        }
        ControlFlow::Continue(())
    }

    /// Refreshes the persisted roots map and returns the roots whose TTL has expired, removing
    /// them from `map`. Every entry left in `map` is protected from collection for this pass (see
    /// the check at the top of the `Collect` job in [`Self::gc_collect`]).
    ///
    /// A resident root with a session-only pin is kept as [`TtlCounter::MostRecent`]. This is
    /// decided here rather than left to `gc_scan_roots`, which cannot see a task whose `Meta` has
    /// been evicted. Every other entry (not resident, or resident without a pin) advances its TTL
    /// clock. Only pins refresh a root: one that gained a persistent parent may age out, and is
    /// then simply not collectible while that parent holds it.
    fn gc_roots_refresh_and_age_out(
        &self,
        map: &mut FxHashMap<TaskId, TtlCounter>,
        now: u64,
    ) -> Vec<TaskId> {
        let ttl_ms = self.gc_root_ttl.as_millis() as u64;

        let mut aged_out = Vec::new();
        map.retain(|id, counter| {
            let pinned = self
                .storage
                .with_task(*id, |task| task.gc_transient_ref_count() > 0)
                .unwrap_or(false);
            if pinned {
                *counter = TtlCounter::MostRecent;
                return true;
            }
            match *counter {
                TtlCounter::MostRecent => {
                    // It was recent in the last pass but not this one. Start the clock
                    *counter = TtlCounter::FirstStale(now);
                    true
                }
                TtlCounter::FirstStale(since) => {
                    if now.saturating_sub(since) > ttl_ms {
                        // Enqueue for collection, which restores it from disk and attempts the
                        // delete. Dropped from the map so the pass does not protect it.
                        aged_out.push(*id);
                        false
                    } else {
                        true
                    }
                }
            }
        });

        aged_out
    }

    pub(super) fn pin_task_for_gc(
        &self,
        task: TaskId,
        turbo_tasks: &TurboTasks<TurboTasksBackend>,
    ) {
        self.gc_update_pin(task, 1, "pin_task_for_gc", turbo_tasks);
    }

    pub(super) fn unpin_task_for_gc(
        &self,
        task: TaskId,
        turbo_tasks: &TurboTasks<TurboTasksBackend>,
    ) {
        self.gc_update_pin(task, -1, "unpin_task_for_gc", turbo_tasks);
    }

    /// Applies `delta` to a task's `transient_ref_count`
    fn gc_update_pin(
        &self,
        task: TaskId,
        delta: i32,
        op: &'static str,
        turbo_tasks: &TurboTasks<TurboTasksBackend>,
    ) {
        // We expect this call to come from outside a turbo-task context, at least sometimes
        // So be defensive about conostructing a context.  If we get none then we are shutting down
        // and it is too late for ref-counting.
        let Some(mut ctx) = self.try_execute_context(turbo_tasks) else {
            return;
        };
        // Technically we only need to manipulate transient data so meta is overkill. But the task
        // must be resident if we are adding a pin so this isn't wasteful
        let mut task = ctx.task(task, TaskDataCategory::Meta);
        task.assert_not_deleted(op);
        task.update_and_get_transient_ref_count(delta);
    }

    /// Runs a full GC pass under the GC phase and returns the number of tasks collected.
    #[doc(hidden)]
    pub fn gc_for_testing(&self, turbo_tasks: &TurboTasks<TurboTasksBackend>) -> usize {
        // A pass sets `deleted` flags, and the persist path only knows how to tombstone those when
        // GC is enabled. Running a pass on a GC-disabled backend would leave soft-deleted tasks
        // that persistence refuses to handle, so require the backend to be configured for GC
        // (`BackendOptions::gc`) rather than silently diverging from production.
        assert!(
            self.gc_enabled,
            "gc_for_testing requires a GC-enabled backend: set `BackendOptions::gc = Some(true)`"
        );
        let _serialize = self.snapshot_in_progress.lock();
        let phase = self
            .snapshot_coord
            .begin_snapshot(|slow| Self::report_slow_settle_for_snapshot(turbo_tasks, slow));
        let (stats, _result, roots) =
            self.gc_collect(turbo_tasks, &phase, /* interruptible= */ false);

        // Persist the roots map this pass produced. Some tests query the roots set and GC itself
        // does as well, this ensures it is available to the next cycle.
        if let Some(roots) = roots
            && let Err(err) = self
                .backing_storage
                .save_snapshot(Some(roots), Vec::<Vec<SnapshotItem>>::new())
        {
            panic!("gc_for_testing: failed to persist GC roots: {err:?}");
        }
        stats.collected
    }
}
