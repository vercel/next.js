//! Core backend engine for turbo-tasks.
//!
//! This module contains [`TurboTasksBackend`], the `Backend` trait implementation. It manages the
//! full lifecycle of tasks: scheduling, execution, dependency tracking, invalidation, and
//! snapshot-based persistence.
//!
//! Graph updates and snapshots are coordinated by the [`SnapshotCoordinator`]: a snapshot waits
//! for a moment with no active operations, then briefly closes admission while it captures the
//! modified tasks. The captured tasks are encoded and written after operations have resumed.

mod activity;
mod cell_data;
mod counter_map;
mod deferred_edges;
pub(crate) mod edge_codec;
mod eviction;
mod gc;
mod operation;
mod snapshot_coordinator;
mod storage;
pub mod storage_schema;

use std::{
    borrow::Cow,
    fmt::Write,
    future::Future,
    hash::BuildHasherDefault,
    mem::take,
    pin::Pin,
    sync::{
        Arc, LazyLock,
        atomic::{AtomicBool, Ordering},
    },
    time::SystemTime,
};

use anyhow::{Result, bail};
use auto_hash_map::AutoMap;
use gc::DEFAULT_GC_ROOT_TTL;
pub use gc::{GcPassResult, GcStats, TtlCounter};
use hashbrown::hash_table::Entry;
use parking_lot::{Mutex, RwLock};
use rustc_hash::{FxHashMap, FxHashSet, FxHasher};
use smallvec::SmallVec;
use tokio::time::{Duration, Instant};
use tracing::{Span, field::display, trace_span};
use turbo_bincode::TurboBincodeBuffer;
use turbo_tasks::{
    CellId, CellKey, DynTaskInputsStorage, RawVc, RawVcUnpacked, ReadCellOptions, ReadCellTracking,
    ReadConsistency, ReadOutcome, ReadOutputOptions, ReadTracking, SharedReference,
    TRANSIENT_TASK_BIT, TaskExecutionReason, TaskId, TaskPersistence, TaskPriority, TraitTypeId,
    TurboTasks, TurboTasksCallApi, TurboTasksPanic, ValueTypeId,
    backend::{
        Backend, CellContent, CellHash, TaskCollectiblesMap, TaskExecutionSpec, TransientTaskType,
        TurboTaskContextError, TurboTaskLocalContextError, TurboTasksError,
        TurboTasksExecutionError, TurboTasksExecutionErrorMessage, TypedCellContent,
        VerificationMode,
    },
    cached_task_type::{CachedTaskType, CachedTaskTypeArc},
    event::{Event, EventDescription, EventListener},
    macro_helpers::NativeFunction,
    message_queue::{DiagnosticEvent, Severity, TimingEvent, TraceEvent},
    parallel,
    registry::get_value_type,
    task_statistics::TaskStatisticsApi,
    util::IdFactoryWithReuse,
};
#[cfg(feature = "task_dirty_cause")]
use turbo_tasks::{FunctionId, TaskDirtyCause};
use turbo_tasks_malloc::TurboMalloc;

#[cfg(not(target_family = "wasm"))]
pub use self::operation::aggregation_queue;
#[cfg(test)]
pub(crate) use self::storage::TrackOutcome;
use self::{
    deferred_edges::{DeferredEdge, DeferredEdges},
    eviction::EvictionControl,
};
pub use self::{
    eviction::EvictionMode,
    storage::{EvictionCounts, SpecificTaskDataCategory, TaskDataCategory},
};
use crate::{
    backend::{
        activity::{ActivityMonitor, BackendActivity, IdleDeadlineStrategy},
        operation::{
            AggregationUpdateJob, AggregationUpdateQueue, ExecuteContext, InteriorMutationScope,
            LeafDistanceUpdateQueue, OutdatedEdge, TaskGuard, TaskType, TaskTypeRef,
            TasksToSchedule, capture_all_edges, cleanup_old_edges, compute_leaf_distance_update,
            connect_child, connect_children, get_aggregation_number, get_uppers, invalidate,
            invalidate_without_scheduling, is_aggregating_node, make_task_dirty_without_scheduling,
            prepare_new_children, update_cell,
        },
        snapshot_coordinator::{OperationGuard, SlowSettle, SnapshotCoordinator, SnapshotPhase},
        storage::{Storage, StorageOptions, encode_snapshot_item},
        storage_schema::{ActivenessAccessors, TaskStorage, TaskStorageAccessors},
    },
    backing_storage::SnapshotItem,
    data::{
        CellRef, CollectibleRef, CollectiblesRef, Dirtyness, InProgressCellState, InProgressState,
        InProgressStateInner, LeafDistance, OutputValue, TransientTask,
    },
    error::{TaskError, TaskErrorItem},
    kv_backing_storage::TurboBackingStorage,
    utils::{
        dash_map_entry::{get_in_shard, get_shard, with_entry_in_shard},
        shard_amount::compute_shard_amount,
    },
};

/// Threshold for parallelizing making dependent tasks dirty.
/// If the number of dependent tasks exceeds this threshold,
/// the operation will be parallelized.
const DEPENDENT_TASKS_DIRTY_PARALLELIZATION_THRESHOLD: usize = 10000;

/// Concatenates the per-chunk results of a parallel invalidation into one batch, allocated once
/// with the total length (no allocation when every chunk is empty).
fn flatten_tasks_to_schedule(chunks: Vec<TasksToSchedule>) -> Vec<(TaskId, TaskPriority)> {
    let mut to_schedule = Vec::with_capacity(chunks.iter().map(|chunk| chunk.len()).sum());
    for chunk in chunks {
        to_schedule.extend(chunk);
    }
    to_schedule
}

/// The minimum useful quantum of GC work: how much a pass always does before it will honour an
/// interrupt.  GC holds an operation lock and so we can block concurrent operations.  Interruption
/// ensures we are responsive and this ensures a minimum amount of progress.
const GC_MIN_PROGRESS: Duration = Duration::from_millis(100);

/// Priority used to re-schedule a task that became stale during execution.
///
/// Stale tasks must run again, but at a priority that reflects why they're being re-run rather
/// than the (likely higher) priority of the original schedule. We use invalidation priority
/// based on the task's leaf distance, parented under either the task's current dirty priority
/// or `leaf()` if it is no longer dirty.
fn compute_stale_priority(task: &TaskGuard<'_>) -> TaskPriority {
    TaskPriority::invalidation(
        task.get_leaf_distance()
            .copied()
            .unwrap_or_default()
            .distance,
    )
    .in_parent(task.is_dirty().unwrap_or(TaskPriority::leaf()))
}

/// Controls how the backend interacts with the persistent backing storage.
#[derive(PartialEq, Eq)]
pub enum StorageMode {
    /// Queries the storage for cache entries that don't exist locally.
    ReadOnly,
    /// Queries the storage for cache entries that don't exist locally.
    /// Regularly pushes changes to the backing storage.
    ReadWrite,
    /// Queries the storage for cache entries that don't exist locally.
    /// On shutdown, pushes all changes to the backing storage.
    ReadWriteOnShutdown,
}

/// Configuration options for [`TurboTasksBackend`].
pub struct BackendOptions {
    /// Enables dependency tracking.
    ///
    /// When disabled: No state changes are allowed. Tasks will never reexecute and stay cached
    /// forever.
    pub dependency_tracking: bool,

    /// Enables active tracking.
    ///
    /// Automatically disabled when `dependency_tracking` is disabled.
    ///
    /// When disabled: All tasks are considered as active.
    pub active_tracking: bool,

    /// Enables the backing storage.
    pub storage_mode: Option<StorageMode>,

    /// Number of tokio worker threads. It will be used to compute the shard amount of parallel
    /// datastructures. If `None`, it will use the available parallelism.
    pub num_workers: Option<usize>,

    /// Avoid big preallocations for faster startup. Should only be used for testing purposes.
    pub small_preallocation: bool,

    /// Strategy for evicting evictable tasks from in-memory storage after a snapshot.
    /// This reclaims memory by clearing persisted data that can be re-loaded from disk on demand.
    pub eviction_mode: EvictionMode,

    /// Whether the reference-counting GC runs for this backend. `None` (default) leaves it off.
    pub gc: Option<bool>,

    /// How long a recorded GC root may go without a session-only pin before it ages out. `None`
    /// (default) uses `DEFAULT_GC_ROOT_TTL`.
    pub gc_root_ttl: Option<Duration>,

    /// How long a GC pass runs before it will honour an interrupt. `None` (default) uses
    /// `GC_MIN_PROGRESS`.
    pub gc_min_progress: Option<Duration>,

    /// Defers adding reverse dependency edges of tracked reads, so that reads of a resident task
    /// only take a shared lock on it. See [`deferred_edges`]. Only takes effect with dependency
    /// tracking. Enabled by default; setting the `TURBO_ENGINE_DEFERRED_EDGES` environment
    /// variable to `0` disables it (for debugging). Edges are only deferred for reads of tasks
    /// that are locked by another thread at the time; `TURBO_ENGINE_DEFERRED_EDGES=always` defers
    /// them for all reads (for testing).
    pub deferred_dependency_edges: bool,
}

impl Default for BackendOptions {
    fn default() -> Self {
        Self {
            dependency_tracking: true,
            active_tracking: true,
            storage_mode: Some(StorageMode::ReadWrite),
            num_workers: None,
            small_preallocation: false,
            eviction_mode: EvictionMode::Off,
            gc: None,
            gc_root_ttl: None,
            gc_min_progress: None,
            deferred_dependency_edges: true,
        }
    }
}

/// Background jobs scheduled by the backend.
pub enum TurboTasksBackendJob {
    /// The background loop that periodically snapshots modified tasks to the backing storage.
    Snapshot,
}

/// Why a snapshot/persist is being performed.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum SnapshotReason {
    Test,
    Stop,
    InitialSnapshotTimeout,
    RegularSnapshotInterval,
    IdleTimeout,
}

impl SnapshotReason {
    fn as_str(self) -> &'static str {
        match self {
            SnapshotReason::Test => "test",
            SnapshotReason::Stop => "stop",
            SnapshotReason::InitialSnapshotTimeout => "initial snapshot timeout",
            SnapshotReason::RegularSnapshotInterval => "regular snapshot interval",
            SnapshotReason::IdleTimeout => "idle timeout",
        }
    }

    /// Whether this snapshot waits for in-flight operations to settle. Otherwise it is skipped
    /// if any operation is active when it starts.
    fn waits_for_operations(self) -> bool {
        // Idle snapshots are opportunistic: an active operation means we are no longer idle, so
        // skip and let the background loop try again rather than pausing the work that woke us.
        !matches!(self, SnapshotReason::IdleTimeout)
    }

    /// Whether a GC pass run for this reason may wind down early when an operation is waiting.
    fn gc_is_interruptible(self) -> bool {
        matches!(self, SnapshotReason::IdleTimeout | SnapshotReason::Test)
    }

    /// True only for `Stop`: at shutdown the whole map is dropped right after, so each task
    /// entry can be drained from the map and freed as it is serialized instead of after the
    /// whole batch is written. This reduces peak memory during `next build` shutdown.
    fn drain_entries(self) -> bool {
        matches!(self, SnapshotReason::Stop)
    }
}

/// The outcome of the last persistence cycle. The backend starts at `Ok` in its constructor.
///
/// `Failed` is sticky: a failed persist (an error or a panic) leaves the task graph and the
/// database out of sync (e.g. `save_snapshot` already consumed `persisted_task_cache_log`
/// entries), so persisting stays disabled for the rest of the session.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum LastPersistenceStatus {
    Ok,
    Failed,
}

/// The backend implementation for turbo-tasks.
///
/// Create one with [`TurboTasksBackend::new`], passing [`BackendOptions`] and a backing storage
/// from [`crate::turbo_backing_storage`] or [`crate::noop_backing_storage`].
pub struct TurboTasksBackend {
    options: BackendOptions,

    start_time: Instant,

    persisted_task_id_factory: IdFactoryWithReuse<TaskId>,
    transient_task_id_factory: IdFactoryWithReuse<TaskId>,

    storage: Storage,

    /// Coordinates the operation/snapshot/GC interleaving protocol. See
    /// [`SnapshotCoordinator`] for details.
    snapshot_coord: SnapshotCoordinator,
    /// Serializes calls to `snapshot_and_persist` (and `gc_for_testing`). The coordinator's
    /// `begin_exclusion` asserts that exclusive phases don't overlap; this mutex
    /// enforces that contract for our callers (background loop and
    /// `stop_and_wait`).
    ///
    /// Also holds the [`LastPersistenceStatus`], which disables persisting after a failure.
    snapshot_in_progress: Mutex<LastPersistenceStatus>,

    /// Experimental feature to enable dead tasks to be deleted from storage and ram.
    gc_enabled: bool,

    stopping: RwLock<bool>,
    /// Whether the backend is idle, busy or stopping, when the current idle period began, and the
    /// accumulated active time. See [`activity`].
    activity: ActivityMonitor,

    task_statistics: TaskStatisticsApi,

    backing_storage: TurboBackingStorage,
    /// How long a recorded GC root may go without a session-only pin before it ages out.
    gc_root_ttl: Duration,

    /// How long a GC pass runs before it will honour an interrupt
    gc_min_progress: Duration,

    /// Buffered reverse dependency edges, when
    /// [`BackendOptions::deferred_dependency_edges`] is in effect.
    deferred_edges: Option<DeferredEdges>,

    /// Defer edges also for reads of tasks that aren't contended (for testing).
    defer_uncontended_reads: AtomicBool,

    #[cfg(feature = "verify_aggregation_graph")]
    root_tasks: Mutex<FxHashSet<TaskId>>,
}

/// What [`TurboTasksBackend::snapshot_and_evict_for_testing`] observed.
#[doc(hidden)]
#[derive(Default)]
pub struct TestSnapshotOutcome {
    /// Whether the snapshot found modifications to persist.
    pub had_new_data: bool,
    /// Tasks evicted from memory at each level.
    pub eviction_counts: EvictionCounts,
    /// The [`GcStats`] and [`GcPassResult`] of the GC pass this snapshot ran, or `None` when GC
    /// is disabled for the backend.
    pub gc: Option<(GcStats, GcPassResult)>,
}

impl TestSnapshotOutcome {
    /// The [`GcStats`] for the GC pass
    pub fn gc_stats(&self) -> &GcStats {
        &self
            .gc
            .as_ref()
            .expect("no GC pass ran: the backend needs `BackendOptions::gc = Some(true)`")
            .0
    }

    /// Whether the GC pass wound down early. `false` when GC is disabled.
    pub fn gc_interrupted(&self) -> bool {
        self.gc
            .as_ref()
            .is_some_and(|(_, result)| result.interrupted)
    }
}

impl TurboTasksBackend {
    /// Invalidates the persistent storage so that it will be deleted the next time a turbopack
    /// instance is created with the filesystem cache enabled.
    ///
    /// `reason_code` should be one of the codes in
    /// [`crate::db_invalidation::invalidation_reasons`].
    pub fn invalidate_storage(&self, reason_code: &str) -> Result<()> {
        self.backing_storage.invalidate(reason_code)
    }

    pub fn new(mut options: BackendOptions, backing_storage: TurboBackingStorage) -> Self {
        let shard_amount = compute_shard_amount(options.num_workers, options.small_preallocation);
        if !options.dependency_tracking {
            options.active_tracking = false;
        }
        let small_preallocation = options.small_preallocation;
        let gc_root_ttl = options.gc_root_ttl.unwrap_or(DEFAULT_GC_ROOT_TTL);
        let gc_min_progress = options.gc_min_progress.unwrap_or(GC_MIN_PROGRESS);
        let next_task_id = backing_storage
            .next_free_task_id()
            .expect("Failed to get task id");

        let mut gc_enabled = options.gc.unwrap_or(false);
        if gc_enabled
            && options.storage_mode == Some(StorageMode::ReadWrite)
            && options.eviction_mode == EvictionMode::Off
        {
            eprintln!(
                "warning: GC is enabled but eviction is disabled; GC would leave collected tasks \
                 resident forever. Forcing GC off. Enable eviction ('auto'/'full') to use GC in \
                 this mode."
            );
            gc_enabled = false;
        }

        let deferred_edges_env = std::env::var("TURBO_ENGINE_DEFERRED_EDGES");
        let deferred_edges = (options.deferred_dependency_edges
            && options.dependency_tracking
            && deferred_edges_env.as_deref() != Ok("0"))
        .then(|| {
            DeferredEdges::new(
                options
                    .num_workers
                    .unwrap_or_else(|| std::thread::available_parallelism().map_or(4, |n| n.get())),
            )
        });
        let defer_uncontended_reads =
            AtomicBool::new(deferred_edges_env.as_deref() == Ok("always"));

        Self {
            options,
            gc_enabled,
            start_time: Instant::now(),
            persisted_task_id_factory: IdFactoryWithReuse::new(
                next_task_id,
                TaskId::try_from(TRANSIENT_TASK_BIT - 1).unwrap(),
            ),
            transient_task_id_factory: IdFactoryWithReuse::new(
                TaskId::try_from(TRANSIENT_TASK_BIT).unwrap(),
                TaskId::MAX,
            ),
            storage: Storage::new(StorageOptions {
                shard_amount,
                small_preallocation,
            }),
            snapshot_coord: SnapshotCoordinator::new(),
            snapshot_in_progress: Mutex::new(LastPersistenceStatus::Ok),
            stopping: RwLock::new(false),
            activity: ActivityMonitor::new(),
            task_statistics: TaskStatisticsApi::default(),
            backing_storage,
            gc_root_ttl,
            gc_min_progress,
            deferred_edges,
            defer_uncontended_reads,
            #[cfg(feature = "verify_aggregation_graph")]
            root_tasks: Default::default(),
        }
    }

    fn execute_context<'a>(
        &'a self,
        turbo_tasks: &'a TurboTasks<TurboTasksBackend>,
    ) -> ExecuteContext<'a> {
        ExecuteContext::new(turbo_tasks)
    }

    /// Like [`TurboTasksBackend::execute_context`], but with an explicit current task priority
    /// instead of the one from the task-local task state. For work that runs on another thread
    /// than the calling task.
    fn execute_context_with_priority<'a>(
        &'a self,
        turbo_tasks: &'a TurboTasks<TurboTasksBackend>,
        current_task_priority: TaskPriority,
    ) -> ExecuteContext<'a> {
        ExecuteContext::new(turbo_tasks).with_current_task_priority(current_task_priority)
    }

    /// Like [`TurboTasksBackend::execute_context`], but refuses to hand out a context once
    /// shutdown has begun, and blocks shutdown for as long as the returned context is alive.
    ///
    /// Use this for entry points reachable from threads that `stop_and_wait` does **not** drain.
    ///
    /// Returns `None` once [`TurboTasksBackend::stopping`] has run, in which case the caller must
    /// do nothing: storage teardown is imminent or already underway.
    fn try_execute_context<'a>(
        &'a self,
        turbo_tasks: &'a TurboTasks<TurboTasksBackend>,
    ) -> Option<ExecuteContext<'a>> {
        let stopping = self.stopping.read();
        if *stopping {
            return None;
        }
        Some(ExecuteContext::new_with_shutdown_guard(
            turbo_tasks,
            stopping,
        ))
    }

    pub(crate) fn start_operation(&self) -> Option<OperationGuard<'_>> {
        if !self.should_persist() {
            return None;
        }
        Some(self.snapshot_coord.begin_operation())
    }

    fn should_persist(&self) -> bool {
        matches!(
            self.options.storage_mode,
            Some(StorageMode::ReadWrite) | Some(StorageMode::ReadWriteOnShutdown)
        )
    }

    /// Perform a snapshot and then evict all evictable tasks from memory.
    ///
    /// This is exposed for integration tests that need to verify the snapshot → evict → restore
    /// cycle works correctly.
    #[doc(hidden)]
    pub fn snapshot_and_evict_for_testing(
        &self,
        turbo_tasks: &TurboTasks<TurboTasksBackend>,
    ) -> TestSnapshotOutcome {
        assert!(
            self.should_persist(),
            "snapshot_and_evict requires persistence"
        );
        let snapshot_result = self.snapshot_and_persist(None, SnapshotReason::Test, turbo_tasks);
        let (had_new_data, gc_outcome) = match snapshot_result {
            Ok(Some((_, new_data, gc_outcome))) => (new_data, gc_outcome),
            // Test snapshots wait for operations to settle, so `None` means persisting is
            // disabled after an earlier failure.
            Ok(None) | Err(_) => {
                // Snapshot/persist failed — skip eviction since the data may not
                // be on disk yet. Evicting now could lose in-memory state that
                // can't be restored.
                return TestSnapshotOutcome::default();
            }
        };
        let eviction_counts = self.storage.evict_after_snapshot(None);
        TestSnapshotOutcome {
            had_new_data,
            eviction_counts,
            gc: gc_outcome,
        }
    }

    /// The number oftasks resident in the map.
    #[doc(hidden)]
    pub fn resident_task_count_for_testing(&self) -> usize {
        self.storage.resident_task_count_for_testing()
    }

    /// The parent priority a dirty task was made dirty with, or `None` if it doesn't exist or is
    /// not dirty. Test-only hook for verifying invalidation priorities.
    #[doc(hidden)]
    pub fn dirty_parent_priority_for_testing(
        &self,
        task: TaskId,
        turbo_tasks: &TurboTasks<TurboTasksBackend>,
    ) -> Option<TaskPriority> {
        let mut ctx = self.execute_context(turbo_tasks);
        let task = ctx.try_task(task, TaskDataCategory::All)?;
        match task.get_dirty() {
            Some(Dirtyness::Dirty {
                parent_priority, ..
            }) => Some(*parent_priority),
            _ => None,
        }
    }

    /// The persistent `parent_count` of a resident task (0 if absent or not resident). Test-only
    /// hook for verifying incremental refcount maintenance.
    #[doc(hidden)]
    pub fn parent_count_for_testing(&self, task: TaskId) -> u32 {
        self.storage
            .with_task(task, |t| t.gc_parent_count())
            .unwrap_or(0)
    }

    /// The transient `transient_ref_count` of a resident task (0 if absent or not resident).
    #[doc(hidden)]
    pub fn transient_ref_count_for_testing(&self, task: TaskId) -> u32 {
        self.storage
            .with_task(task, |t| t.gc_transient_ref_count())
            .unwrap_or(0)
    }

    /// The number of buffered deferred reverse dependency edges (see `deferred_edges`), or `None`
    /// when deferred edges are disabled. Test-only hook.
    #[doc(hidden)]
    pub fn deferred_edge_count_for_testing(&self) -> Option<usize> {
        self.deferred_edges.as_ref().map(|deferred| deferred.len())
    }

    /// Defers dependency edges for all reads, not only reads of contended tasks, when deferred
    /// edges are enabled. Test-only hook.
    #[doc(hidden)]
    pub fn defer_all_reads_for_testing(&self) {
        self.defer_uncontended_reads.store(true, Ordering::Relaxed);
    }

    /// The number of hashed keyed dependents (dependency edges of readers on keys of its cells,
    /// `cell_dependents_keyed`) of a task, restoring it if needed. Test-only hook.
    #[doc(hidden)]
    pub fn keyed_cell_dependents_count_for_testing(
        &self,
        task: TaskId,
        turbo_tasks: &TurboTasks<TurboTasksBackend>,
    ) -> usize {
        let mut ctx = self.execute_context(turbo_tasks);
        let Some(mut task) = ctx.try_task(task, TaskDataCategory::All) else {
            return 0;
        };
        // Count the dependents whose reverse edge is still buffered too.
        self.take_deferred_edges_into(&mut task);
        task.iter_cell_dependents_keyed().count()
    }

    /// The effective aggregation number of a task (`None` if it doesn't exist). `u32::MAX` means
    /// the task is an aggregation root. Test-only hook.
    #[doc(hidden)]
    pub fn aggregation_number_for_testing(
        &self,
        task: TaskId,
        turbo_tasks: &TurboTasks<TurboTasksBackend>,
    ) -> Option<u32> {
        let mut ctx = self.execute_context(turbo_tasks);
        let task = ctx.try_task(task, TaskDataCategory::Meta)?;
        Some(get_aggregation_number(&task))
    }

    /// The number of collectibles with changes that `task` hasn't sent to its uppers yet, because
    /// the task is dirty (see delayed collectible propagation in `aggregation_update.rs`).
    #[doc(hidden)]
    pub fn pending_collectibles_count_for_testing(
        &self,
        task: TaskId,
        turbo_tasks: &TurboTasks<TurboTasksBackend>,
    ) -> Option<usize> {
        let mut ctx = self.execute_context(turbo_tasks);
        let task = ctx.try_task(task, TaskDataCategory::Meta)?;
        Some(task.pending_collectibles_len())
    }

    /// Whether `task` is dirty (in any session).
    #[doc(hidden)]
    pub fn is_dirty_for_testing(
        &self,
        task: TaskId,
        turbo_tasks: &TurboTasks<TurboTasksBackend>,
    ) -> Option<bool> {
        let mut ctx = self.execute_context(turbo_tasks);
        let task = ctx.try_task(task, TaskDataCategory::Meta)?;
        Some(task.is_dirty().is_some())
    }

    /// The GC roots set as currently persisted on disk (task id -> [`TtlCounter`]).
    #[doc(hidden)]
    pub fn persisted_gc_roots_for_testing(&self) -> Vec<(TaskId, TtlCounter)> {
        self.backing_storage.roots().unwrap_or_default()
    }
    /// Opens `task` with the must-exist [`ExecuteContext::task`] and drops the guard. Test-only
    /// hook to exercise the non-fabricating existence guarantee: this panics if `task` exists in
    /// neither memory nor persistent storage (rather than fabricating a blank).
    #[doc(hidden)]
    pub fn assert_task_exists_for_testing(
        &self,
        task: TaskId,
        turbo_tasks: &TurboTasks<TurboTasksBackend>,
    ) {
        let mut ctx = self.execute_context(turbo_tasks);
        let _ = ctx.task(task, TaskDataCategory::All);
    }

    fn should_restore(&self) -> bool {
        self.options.storage_mode.is_some()
    }

    fn should_track_dependencies(&self) -> bool {
        self.options.dependency_tracking
    }

    fn should_track_activeness(&self) -> bool {
        self.options.active_tracking
    }

    fn track_cache_hit_by_fn(&self, native_fn: &'static NativeFunction) {
        self.task_statistics
            .map(|stats| stats.increment_cache_hit(native_fn));
    }

    fn track_cache_miss_by_fn(&self, native_fn: &'static NativeFunction) {
        self.task_statistics
            .map(|stats| stats.increment_cache_miss(native_fn));
    }

    fn track_execution_by_fn(&self, native_fn: &'static NativeFunction) {
        self.task_statistics
            .map(|stats| stats.increment_execution(native_fn));
    }

    /// Reconstructs a full [`TurboTasksExecutionError`] from the compact [`TaskError`] storage
    /// representation. For [`TaskError::TaskChain`], this looks up the source error from the last
    /// task's output and rebuilds the nested `TaskContext` wrappers with `TurboTasksCallApi`
    /// references for lazy name resolution.
    fn task_error_to_turbo_tasks_execution_error(
        &self,
        error: &TaskError,
        ctx: &mut ExecuteContext<'_>,
    ) -> TurboTasksExecutionError {
        match error {
            TaskError::Panic(panic) => TurboTasksExecutionError::Panic(panic.clone()),
            TaskError::Error(item) => TurboTasksExecutionError::Error(Arc::new(TurboTasksError {
                message: item.message.clone(),
                source: item
                    .source
                    .as_ref()
                    .map(|e| self.task_error_to_turbo_tasks_execution_error(e, ctx)),
            })),
            TaskError::LocalTaskContext(local_task_context) => {
                TurboTasksExecutionError::LocalTaskContext(Arc::new(TurboTaskLocalContextError {
                    name: local_task_context.name.clone(),
                    source: local_task_context
                        .source
                        .as_ref()
                        .map(|e| self.task_error_to_turbo_tasks_execution_error(e, ctx)),
                }))
            }
            TaskError::TaskChain(chain) => {
                let task_id = chain.last().unwrap();
                // Eventual consistency (or GC) will cause errors to no longer be available
                fn make_missing_error_error(hint: &'static str) -> TurboTasksExecutionError {
                    TurboTasksExecutionError::Panic(Arc::new(TurboTasksPanic {
                        message: TurboTasksExecutionErrorMessage::PIISafe(Cow::Owned(format!(
                            "Error no longer available: {hint}"
                        ))),
                        location: None,
                        kind: Default::default(),
                    }))
                }
                // When recovering a chain, eventual consistency means that the task can be missing
                // and it might also not be an error any more, handle both.
                let error = if let Some(task) = ctx.try_task(*task_id, TaskDataCategory::Meta) {
                    match task.get_output() {
                        Some(OutputValue::Error(error)) => {
                            let error = error.clone();
                            drop(task);
                            self.task_error_to_turbo_tasks_execution_error(&error, ctx)
                        }
                        _ => make_missing_error_error("not errored"),
                    }
                } else {
                    make_missing_error_error("task missing, likely garbage collected")
                };

                let mut current_error = error;
                for &task_id in chain.iter().rev() {
                    current_error =
                        TurboTasksExecutionError::TaskContext(Arc::new(TurboTaskContextError {
                            task_id,
                            source: Some(current_error),
                            turbo_tasks: ctx.turbo_tasks(),
                        }));
                }
                current_error
            }
        }
    }
}

/// Intermediate result of step 1 of task execution completion.
struct TaskExecutionCompletePrepareResult {
    pub new_children: FxHashSet<TaskId>,
    pub is_now_immutable: bool,
    #[cfg(feature = "verify_determinism")]
    pub no_output_set: bool,
    #[cfg(feature = "task_dirty_cause")]
    pub function_id: Option<FunctionId>,
    pub new_output: Option<OutputValue>,
    pub output_dependent_tasks: SmallVec<[TaskId; 4]>,
    pub is_recomputation: bool,
    pub is_session_dependent: bool,
}

/// Locks the task being read, and the reader too when a dependency edge may need to be added.
///
/// Returns `None` if the task being read is gone (collected by GC, or missing from storage).
fn lock_task_and_optional_reader<'e>(
    ctx: &mut ExecuteContext<'e>,
    task_id: TaskId,
    reader_id: Option<TaskId>,
) -> Option<(TaskGuard<'e>, Option<TaskGuard<'e>>)> {
    let task = ctx.try_task(task_id, TaskDataCategory::All)?;
    let Some(reader_id) = reader_id else {
        return Some((task, None));
    };

    // Immutable tasks never need dependency edges and can never be invalidated. Avoid locking the
    // reader too in that common case. When the task is still mutable, lock the reader together
    // with it to preserve the invalidation race guarantee: locking the reader separately could
    // lose an invalidation that races with dependency edge insertion.
    if task.immutable() && !cfg!(feature = "verify_immutable") {
        Some((task, None))
    } else {
        // Keeps the task locked when the reader can be locked right away, otherwise relocks both.
        let (task, reader) = ctx.task_pair_upgrade(task, reader_id, TaskDataCategory::All);
        // When the task was relocked, it can have become immutable in between. Recheck under the
        // final lock so callers can rely on a reader guard only being returned when dependency
        // edges may still be added.
        if task.immutable() && !cfg!(feature = "verify_immutable") {
            drop(reader);
            Some((task, None))
        } else {
            Some((task, Some(reader)))
        }
    }
}

/// Read-only access to a task's storage under a shared lock, for the read paths with deferred
/// edges. The storage must be restored ([`TaskDataCategory::All`]).
struct TaskReadView<'a>(&'a TaskStorage);

impl TaskStorageAccessors for TaskReadView<'_> {
    fn typed(&self) -> &TaskStorage {
        self.0
    }

    fn typed_mut(&mut self) -> &mut TaskStorage {
        unreachable!("TaskReadView is read-only")
    }

    fn track_modification(
        &mut self,
        _category: SpecificTaskDataCategory,
        _name: &str,
    ) -> storage::TrackOutcome {
        unreachable!("TaskReadView is read-only")
    }

    fn undo_track_modification(&mut self, _outcome: storage::TrackOutcome) {
        unreachable!("TaskReadView is read-only")
    }

    fn check_access(&self, _category: SpecificTaskDataCategory) {}
}

/// Whether a task can be read with only a shared lock: it's resident with all of its data and
/// not deleted.
fn is_readable_shared(task: &TaskStorage) -> bool {
    !task.flags.deleted() && task.flags.is_restored(TaskDataCategory::All)
}

/// Whether reads of a task need dependency edges.
fn needs_dependency_edges(task: &impl TaskStorageAccessors) -> bool {
    !task.immutable() || cfg!(feature = "verify_immutable")
}

/// Adds deferred reverse edges to their read task, which is locked exclusively.
fn apply_deferred_edges(task: &mut TaskGuard<'_>, edges: Vec<DeferredEdge>) {
    // Immutable tasks never need dependency edges and can never be invalidated.
    if edges.is_empty() || !needs_dependency_edges(task) {
        return;
    }
    for edge in edges {
        debug_assert_eq!(edge.target_task(), task.id());
        match edge {
            DeferredEdge::Output { reader, .. } => task.push_output_dependent(reader),
            DeferredEdge::Cell { target, reader } => task.push_cell_dependents(CellRef {
                task: reader,
                cell: target.cell,
            }),
            DeferredEdge::KeyedCell {
                target,
                key,
                reader,
            } => task.add_keyed_cell_dependent((
                CellRef {
                    task: reader,
                    cell: target.cell,
                },
                key,
            )),
        }
    }
}

/// The error a read of a missing task (see [`lock_task_and_optional_reader`]) fails with.
fn collected_task_read_error(task_id: TaskId, operation: &str) -> anyhow::Error {
    anyhow::anyhow!(
        "{operation}: task {task_id} no longer exists (it was garbage collected). The reading \
         task holds a stale reference to it and is expected to be dropped by its parent."
    )
}

/// Whether an eventually consistent read of the output of `task` waits until the aggregated
/// subgraph of the task is clean ("partially strongly consistent" read).
///
/// This applies to aggregating tasks only, since only they have the aggregated dirty state of a
/// subgraph. They aggregate their inner subgraph, not the subgraphs of their followers, so this is
/// weaker than a strongly consistent read, which reads a root task that aggregates its whole
/// subgraph. The task doesn't become a root. Reads of leaf tasks stay eventually consistent.
///
/// When the task is in progress or has no output, the read waits for the execution of the task (or
/// executes it inline) as usual, and checks again when reading again.
fn should_wait_until_clean_for_eventual_read(task: &TaskGuard<'_>) -> bool {
    if !is_aggregating_node(get_aggregation_number(task)) {
        return false;
    }
    if task.get_in_progress().is_some() || !task.has_output() {
        return false;
    }
    task.is_dirty().is_some() || task.has_dirty_containers()
}

// Operations
impl TurboTasksBackend {
    /// Adds the taken deferred edges of `target` to it, see [`DeferredEdges::flush_all`].
    fn apply_flushed_deferred_edges(
        ctx: &mut ExecuteContext<'_>,
        target: TaskId,
        take: &mut dyn FnMut() -> Vec<DeferredEdge>,
    ) {
        // The read task can't be gone: GC applies all deferred edges before it collects tasks, and
        // a read of a collected task fails without an edge.
        let Some(mut task) = ctx.try_task(target, TaskDataCategory::All) else {
            let edges = take();
            debug_assert!(edges.is_empty(), "deferred edges of a missing task");
            return;
        };
        let edges = take();
        apply_deferred_edges(&mut task, edges);
    }

    /// Applies the deferred edges buffered by the current thread. Must be called without holding
    /// a task lock.
    fn flush_own_deferred_edges(&self, ctx: &mut ExecuteContext<'_>) {
        if let Some(deferred) = &self.deferred_edges {
            deferred
                .flush_own(|target, take| Self::apply_flushed_deferred_edges(ctx, target, take));
        }
    }

    /// Applies all deferred edges. Must be called without holding a task lock.
    fn flush_all_deferred_edges(&self, ctx: &mut ExecuteContext<'_>) {
        if let Some(deferred) = &self.deferred_edges
            && !deferred.is_empty()
        {
            deferred
                .flush_all(|target, take| Self::apply_flushed_deferred_edges(ctx, target, take));
        }
    }

    /// Applies all deferred edges in the exclusion phase of a snapshot or GC pass, where no other
    /// operation can buffer new ones.
    fn flush_deferred_edges_excluded(
        &self,
        turbo_tasks: &TurboTasks<TurboTasksBackend>,
        phase: &SnapshotPhase<'_>,
    ) {
        if self.deferred_edges.as_ref().is_some_and(|d| !d.is_empty()) {
            // Applying an edge doesn't make a task collectible, so there is nothing to report.
            let mut ctx = ExecuteContext::new_for_gc(turbo_tasks, phase, &|_| {});
            self.flush_all_deferred_edges(&mut ctx);
            debug_assert!(self.deferred_edges.as_ref().is_none_or(|d| d.is_empty()));
        }
    }

    /// Adds the deferred reverse edges of `task` to it, before its dependents are collected.
    pub(crate) fn take_deferred_edges_into(&self, task: &mut TaskGuard<'_>) {
        if let Some(deferred) = &self.deferred_edges {
            let edges = deferred.take_for_target(task.id());
            apply_deferred_edges(task, edges);
        }
    }

    /// Removes a deferred reverse edge that is still buffered, returning whether it was. The
    /// caller holds the exclusive lock of the edge's read task.
    pub(crate) fn remove_deferred_edge(&self, edge: &DeferredEdge) -> bool {
        self.deferred_edges
            .as_ref()
            .is_some_and(|deferred| deferred.remove(edge))
    }

    /// Reads a cell with a deferred reverse edge (see [`deferred_edges`]), taking only a shared
    /// lock on the read task. `reader` is `None` for a read that doesn't add a dependency edge.
    /// Returns `None` when this doesn't apply, e.g. when the cell content is missing or the reader
    /// can't be locked right away; the caller then uses the normal read path.
    fn try_read_task_cell_with_deferred_edge(
        &self,
        ctx: &mut ExecuteContext<'_>,
        deferred: &DeferredEdges,
        task_id: TaskId,
        reader: Option<TaskId>,
        cell: CellId,
        key: Option<CellKey>,
    ) -> Option<SharedReference> {
        let mut flush = false;
        let content = self.storage.with_task(task_id, |task| {
            if !is_readable_shared(task) {
                return None;
            }
            let view = TaskReadView(task);
            let content = view.get_cell_data(&cell)?.clone();
            let Some(reader) = reader.filter(|_| needs_dependency_edges(&view)) else {
                return Some(content);
            };
            // Add the forward edge on the reader and queue the reverse edge while the read task
            // stays locked, so that a change of the cell after this read finds the edge. The read
            // task's shard is locked, so the reader is only try-locked.
            let mut reader_task = ctx.try_task_nonblocking(reader, TaskDataCategory::All)?;
            let target = CellRef {
                task: task_id,
                cell,
            };
            // Only a new forward edge needs its reverse edge, see `try_read_task_cell`.
            match key {
                None => {
                    if !reader_task.remove_outdated_cell_dependencies(&target)
                        && reader_task.add_cell_dependencies(target)
                    {
                        flush = deferred.push(DeferredEdge::Cell { target, reader });
                    }
                }
                Some(key) => {
                    if !reader_task.remove_outdated_cell_dependencies_keyed(&(target, key))
                        && reader_task.add_cell_dependencies_keyed((target, key))
                    {
                        flush = deferred.push(DeferredEdge::KeyedCell {
                            target,
                            key,
                            reader,
                        });
                    }
                }
            }
            Some(content)
        })??;
        if flush {
            self.flush_own_deferred_edges(ctx);
        }
        Some(content)
    }

    /// Reads a task output with a deferred reverse edge, like
    /// [`Self::try_read_task_cell_with_deferred_edge`].
    fn try_read_task_output_with_deferred_edge(
        &self,
        ctx: &mut ExecuteContext<'_>,
        deferred: &DeferredEdges,
        task_id: TaskId,
        reader: Option<TaskId>,
    ) -> Option<RawVc> {
        let mut flush = false;
        // The reader's updated leaf distance together with its output dependents, which need to be
        // updated after all locks are released.
        let mut leaf_distance_propagation: Option<(LeafDistance, SmallVec<[TaskId; 4]>)> = None;
        let output = self.storage.with_task(task_id, |task| {
            if !is_readable_shared(task) {
                return None;
            }
            let view = TaskReadView(task);
            if view.get_in_progress().is_some() {
                return None;
            }
            // Reads of aggregating tasks wait until they are clean, see
            // `should_wait_until_clean_for_eventual_read`. That needs the normal path.
            if is_aggregating_node(
                view.get_aggregation_number()
                    .map(|a| a.effective)
                    .unwrap_or_default(),
            ) {
                let is_dirty = match view.get_dirty() {
                    None => false,
                    Some(Dirtyness::Dirty { .. }) => true,
                    Some(Dirtyness::SessionDependent) => !view.current_session_clean(),
                };
                let dirty_containers = view
                    .get_aggregated_dirty_container_count()
                    .copied()
                    .unwrap_or_default();
                let has_dirty_containers = dirty_containers > 0
                    && dirty_containers
                        > view
                            .get_aggregated_current_session_clean_container_count()
                            .copied()
                            .unwrap_or_default();
                if is_dirty || has_dirty_containers {
                    return None;
                }
            }
            let output = match view.get_output()? {
                OutputValue::Cell(cell) => RawVc::task_cell(cell.task, cell.cell),
                OutputValue::Output(task) => RawVc::task_output(*task),
                // Errors need to be reconstructed, which needs the normal path.
                OutputValue::Error(_) => return None,
            };
            let Some(reader) = reader.filter(|_| needs_dependency_edges(&view)) else {
                return Some(output);
            };
            // See `try_read_task_cell_with_deferred_edge`, and `try_read_task_output` for the
            // leaf distance.
            let mut reader_task = ctx.try_task_nonblocking(reader, TaskDataCategory::All)?;
            if !reader_task.remove_outdated_output_dependencies(&task_id)
                && reader_task.add_output_dependencies(task_id)
            {
                flush = deferred.push(DeferredEdge::Output {
                    target: task_id,
                    reader,
                });
                let leaf_distance = view.get_leaf_distance().copied().unwrap_or_default();
                if let Some(new_reader_leaf_distance) = compute_leaf_distance_update(
                    reader_task.get_leaf_distance().copied().unwrap_or_default(),
                    leaf_distance.distance,
                    leaf_distance.max_distance_in_buffer,
                ) {
                    reader_task.set_leaf_distance(new_reader_leaf_distance);
                    let dependents: SmallVec<[TaskId; 4]> =
                        reader_task.iter_output_dependent().collect();
                    if !dependents.is_empty() {
                        leaf_distance_propagation = Some((new_reader_leaf_distance, dependents));
                    }
                }
            }
            Some(output)
        })??;
        if let Some((reader_leaf_distance, dependents)) = leaf_distance_propagation {
            let mut queue = LeafDistanceUpdateQueue::new();
            queue.push_dependents(dependents, reader_leaf_distance);
            queue.execute(ctx);
        }
        if flush {
            self.flush_own_deferred_edges(ctx);
        }
        Some(output)
    }

    fn try_read_task_output(
        &self,
        task_id: TaskId,
        reader: Option<TaskId>,
        options: ReadOutputOptions,
        turbo_tasks: &TurboTasks<TurboTasksBackend>,
    ) -> Result<ReadOutcome<RawVc>> {
        self.assert_not_persistent_calling_transient(reader, task_id);

        let mut ctx = self.execute_context(turbo_tasks);
        let need_reader_task = reader.and_then(|reader_id| {
            (self.should_track_dependencies()
                && !matches!(options.tracking, ReadTracking::Untracked)
                && reader_id != task_id)
                .then_some(reader_id)
        });
        if let Some(deferred) = &self.deferred_edges
            && matches!(options.consistency, ReadConsistency::Eventual)
            // Deferring only pays off when the read task is contended: otherwise the normal path
            // is cheaper.
            && (self.defer_uncontended_reads.load(Ordering::Relaxed)
                || self.storage.is_locked(task_id))
            && let Some(output) = self.try_read_task_output_with_deferred_edge(
                &mut ctx,
                deferred,
                task_id,
                // Only a tracked read of a successful output adds an edge.
                need_reader_task.filter(|_| matches!(options.tracking, ReadTracking::Tracked)),
            )
        {
            return Ok(ReadOutcome::Value(output));
        }
        let Some((mut task, mut reader_task)) =
            lock_task_and_optional_reader(&mut ctx, task_id, need_reader_task)
        else {
            return Err(collected_task_read_error(task_id, "read_task_output"));
        };

        fn listen_to_done_event(
            reader_description: Option<EventDescription>,
            tracking: ReadTracking,
            done_event: &Event,
        ) -> EventListener {
            done_event.listen_with_note(move || {
                move || {
                    if let Some(reader_description) = reader_description.as_ref() {
                        format!(
                            "try_read_task_output from {} ({})",
                            reader_description, tracking
                        )
                    } else {
                        format!("try_read_task_output ({})", tracking)
                    }
                }
            })
        }

        /// Reports whether the task is already being computed, and — crucially for the reader —
        /// whether a worker has actually started it. A task that is only `Scheduled` can be taken
        /// over and executed by the reader; one that is `InProgress` can only be waited for.
        fn check_in_progress<T>(
            task: &TaskGuard<'_>,
            reader_description: Option<EventDescription>,
            tracking: ReadTracking,
        ) -> Option<Result<ReadOutcome<T>>> {
            match task.get_in_progress() {
                Some(InProgressState::Scheduled { done_event, .. }) => {
                    Some(Ok(ReadOutcome::Scheduled(listen_to_done_event(
                        reader_description,
                        tracking,
                        done_event,
                    ))))
                }
                Some(InProgressState::InProgress(InProgressStateInner { done_event, .. })) => {
                    Some(Ok(ReadOutcome::InProgress(listen_to_done_event(
                        reader_description,
                        tracking,
                        done_event,
                    ))))
                }
                Some(InProgressState::Canceled) => Some(Err(anyhow::anyhow!(
                    "{} was canceled",
                    task.get_task_description()
                ))),
                None => None,
            }
        }

        // Strongly consistent reads, and eventually consistent reads of aggregating tasks (see
        // `should_wait_until_clean_for_eventual_read`), wait until the aggregated subgraph of the
        // task is clean.
        let wait_until_clean = if matches!(options.consistency, ReadConsistency::Strong) {
            if task
                .get_persistent_task_type()
                .is_some_and(|t| !t.native_fn().is_root)
            {
                drop(task);
                drop(reader_task);
                panic!(
                    "Strongly consistent read of non-root task {} (reader: {}). The `root` \
                     attribute is missing on the task.",
                    self.debug_get_task_description(task_id),
                    reader.map_or_else(
                        || "unknown".to_string(),
                        |r| self.debug_get_task_description(r)
                    )
                );
            }

            // Check the dirty count of the root node
            (task.has_dirty_containers() || task.is_dirty().is_some())
                .then_some("strongly consistent")
        } else {
            should_wait_until_clean_for_eventual_read(&task)
                .then_some("partially strongly consistent")
        };
        if let Some(consistency) = wait_until_clean {
            let activeness = task.get_activeness_state_mut();
            let mut task_ids_to_schedule: Vec<_> = Vec::new();
            // When there are dirty task, subscribe to the all_clean_event
            let activeness = if let Some(activeness) = activeness {
                // This makes sure all tasks stay active and this task won't stale.
                // active_until_clean is automatically removed when this
                // task is clean.
                activeness.set_active_until_clean();
                activeness
            } else {
                // If we don't have a root state, add one. This also makes sure all tasks stay
                // active and this task won't stale. active_until_clean
                // is automatically removed when this task is clean.
                if ctx.should_track_activeness() {
                    // A newly added Activeness need to make sure to schedule the tasks
                    task_ids_to_schedule = task.dirty_containers().collect();
                    task_ids_to_schedule.push(task_id);
                }
                let activeness = task.activeness_state_mut_or_insert(task_id);
                activeness.set_active_until_clean();
                activeness
            };
            let listener = activeness.all_clean_event.listen_with_note(move || {
                // Reach the backend through the pinned `turbo_tasks` handle rather than
                // cloning `self`: pinning keeps the backend alive for the closure's lifetime.
                let tt = turbo_tasks.pin();
                move || {
                    let mut ctx = tt.backend().execute_context(&tt);
                    let mut visited = FxHashSet::default();
                    fn indent(s: &str) -> String {
                        s.split_inclusive('\n')
                            .flat_map(|line: &str| ["  ", line].into_iter())
                            .collect::<String>()
                    }
                    fn get_info(
                        ctx: &mut ExecuteContext<'_>,
                        task_id: TaskId,
                        parent_and_count: Option<(TaskId, i32)>,
                        visited: &mut FxHashSet<TaskId>,
                    ) -> String {
                        let task = ctx.task(task_id, TaskDataCategory::All);
                        let is_dirty = task.is_dirty();
                        let in_progress =
                            task.get_in_progress()
                                .map_or("not in progress", |p| match p {
                                    InProgressState::InProgress(_) => "in progress",
                                    InProgressState::Scheduled { .. } => "scheduled",
                                    InProgressState::Canceled => "canceled",
                                });
                        let activeness = if task.is_active() {
                            format!(
                                "active count {}, {:?}",
                                task.active_count(),
                                task.get_activeness_state()
                            )
                        } else {
                            "not active".to_string()
                        };
                        let aggregation_number = get_aggregation_number(&task);
                        let missing_upper = if let Some((parent_task_id, _)) = parent_and_count {
                            let uppers = get_uppers(&task);
                            !uppers.contains(&parent_task_id)
                        } else {
                            false
                        };

                        // Check the dirty count of the root node
                        let has_dirty_containers = task.has_dirty_containers();

                        let task_description = task.get_task_description();
                        let is_dirty_label = if let Some(parent_priority) = is_dirty {
                            format!(", dirty({parent_priority})")
                        } else {
                            String::new()
                        };
                        let has_dirty_containers_label = if has_dirty_containers {
                            ", dirty containers"
                        } else {
                            ""
                        };
                        let count = if let Some((_, count)) = parent_and_count {
                            format!(" {count}")
                        } else {
                            String::new()
                        };
                        let mut info = format!(
                            "{task_id} {task_description}{count} (aggr={aggregation_number}, \
                             {in_progress}, \
                             {activeness}{is_dirty_label}{has_dirty_containers_label})",
                        );
                        let children: Vec<_> = task.dirty_containers_with_count().collect();
                        drop(task);

                        if missing_upper {
                            info.push_str("\n  ERROR: missing upper connection");
                        }

                        if has_dirty_containers || !children.is_empty() {
                            writeln!(info, "\n  dirty tasks:").unwrap();

                            for (child_task_id, count) in children {
                                let task_description = ctx
                                    .task(child_task_id, TaskDataCategory::Data)
                                    .get_task_description();
                                if visited.insert(child_task_id) {
                                    let child_info = get_info(
                                        ctx,
                                        child_task_id,
                                        Some((task_id, count)),
                                        visited,
                                    );
                                    info.push_str(&indent(&child_info));
                                    if !info.ends_with('\n') {
                                        info.push('\n');
                                    }
                                } else {
                                    writeln!(
                                        info,
                                        "  {child_task_id} {task_description} {count} (already \
                                         visited)"
                                    )
                                    .unwrap();
                                }
                            }
                        }
                        info
                    }
                    let info = get_info(&mut ctx, task_id, None, &mut visited);
                    format!("try_read_task_output ({consistency}) from {reader:?}\n{info}")
                }
            });
            drop(reader_task);
            drop(task);
            if !task_ids_to_schedule.is_empty() {
                let mut queue = AggregationUpdateQueue::new();
                queue.extend_find_and_schedule_dirty(task_ids_to_schedule);
                queue.execute(&mut ctx);
            }

            return Ok(ReadOutcome::InProgress(listener));
        }

        let reader_description = reader_task
            .as_ref()
            .map(|r| EventDescription::new(|| r.get_task_desc_fn()))
            .or_else(|| {
                need_reader_task.map(|reader_id| {
                    EventDescription::new(move || move || format!("{reader_id:?}"))
                })
            });
        if let Some(value) = check_in_progress(&task, reader_description.clone(), options.tracking)
        {
            return value;
        }

        if let Some(output) = task.get_output() {
            let result = match output {
                OutputValue::Cell(cell) => Ok(RawVc::task_cell(cell.task, cell.cell)),
                OutputValue::Output(task) => Ok(RawVc::task_output(*task)),
                OutputValue::Error(error) => Err(error.clone()),
            };
            if let Some(mut reader_task) = reader_task.take()
                && options.tracking.should_track(result.is_err())
            {
                #[cfg(feature = "trace_task_output_dependencies")]
                let _span = tracing::trace_span!(
                    "add output dependency",
                    task = %task_id,
                    dependent_task = ?reader
                )
                .entered();
                // The reader's updated leaf distance together with its output dependents, which
                // need to be updated after all locks are released.
                let mut leaf_distance_propagation: Option<(LeafDistance, SmallVec<[TaskId; 4]>)> =
                    None;
                #[cfg(feature = "trace_leaf_distance_update")]
                let mut leaf_distance_span = None;
                let reader = reader.unwrap();
                // Note: We use `task_pair` earlier to lock the task and its reader at the same
                // time. If we didn't and just locked the reader here, an invalidation could occur
                // between grabbing the locks. If that happened, and if the task is "outdated" or
                // doesn't have the dependency edge yet, the invalidation would be lost.
                //
                // The reader's forward edge tells whether the reverse edge exists: an edge from the
                // reader's previous execution (outdated) or an earlier read in this execution
                // already has one, so only a new edge adds it.
                let is_new_edge = !reader_task.remove_outdated_output_dependencies(&task_id)
                    && reader_task.add_output_dependencies(task_id);
                if is_new_edge {
                    task.push_output_dependent(reader);
                    // Ensure that dependent leaf distance is strictly monotonic increasing.
                    let leaf_distance = task.get_leaf_distance().copied().unwrap_or_default();
                    if let Some(new_reader_leaf_distance) = compute_leaf_distance_update(
                        reader_task.get_leaf_distance().copied().unwrap_or_default(),
                        leaf_distance.distance,
                        leaf_distance.max_distance_in_buffer,
                    ) {
                        #[cfg(feature = "trace_leaf_distance_update")]
                        {
                            leaf_distance_span = Some(tracing::trace_span!(
                                "update leaf distance (inline)",
                                dependencies_distance = leaf_distance.distance,
                                dependencies_max_distance_in_buffer =
                                    leaf_distance.max_distance_in_buffer
                            ));
                        }
                        reader_task.set_leaf_distance(new_reader_leaf_distance);
                        let dependents: SmallVec<[TaskId; 4]> =
                            reader_task.iter_output_dependent().collect();
                        if !dependents.is_empty() {
                            leaf_distance_propagation =
                                Some((new_reader_leaf_distance, dependents));
                        }
                    }
                }

                drop(task);
                drop(reader_task);

                if let Some((reader_leaf_distance, dependents)) = leaf_distance_propagation {
                    #[cfg(feature = "trace_leaf_distance_update")]
                    let _guard = leaf_distance_span.map(|span| span.entered());
                    let mut queue = LeafDistanceUpdateQueue::new();
                    queue.push_dependents(dependents, reader_leaf_distance);
                    queue.execute(&mut ctx);
                }
            } else {
                drop(task);
            }

            return result.map(ReadOutcome::Value).map_err(|error| {
                self.task_error_to_turbo_tasks_execution_error(&error, &mut ctx)
                    .with_task_context(task_id, turbo_tasks.pin())
                    .into()
            });
        }
        drop(reader_task);

        let note = EventDescription::new(|| {
            move || {
                if let Some(reader) = reader_description.as_ref() {
                    format!("try_read_task_output (recompute) from {reader}",)
                } else {
                    "try_read_task_output (recompute, untracked)".to_string()
                }
            }
        });

        // Output doesn't exist. We need to schedule the task to compute it.
        let (in_progress_state, listener) = InProgressState::new_scheduled_with_listener(
            TaskExecutionReason::OutputNotAvailable,
            EventDescription::new(|| task.get_task_desc_fn()),
            note,
        );

        // It's not possible that the task is InProgress at this point. If it is InProgress {
        // done: true } it must have Output and would early return.
        let old = task.set_in_progress(in_progress_state);
        debug_assert!(old.is_none(), "InProgress already exists");
        ctx.schedule_task(&task, TaskPriority::Recomputation);

        Ok(ReadOutcome::Scheduled(listener))
    }

    fn try_read_task_cell(
        &self,
        task_id: TaskId,
        reader: Option<TaskId>,
        cell: CellId,
        options: ReadCellOptions,
        turbo_tasks: &TurboTasks<TurboTasksBackend>,
    ) -> Result<ReadOutcome<TypedCellContent>> {
        self.assert_not_persistent_calling_transient(reader, task_id);

        fn add_cell_dependency(
            task_id: TaskId,
            mut task: TaskGuard<'_>,
            reader: Option<TaskId>,
            reader_task: Option<TaskGuard<'_>>,
            cell: CellId,
            key: Option<CellKey>,
        ) {
            if let Some(mut reader_task) = reader_task {
                let reader = reader.unwrap();
                let reverse = CellRef { task: reader, cell };

                // Note: We use `task_pair` earlier to lock the task and its reader at the same
                // time. If we didn't and just locked the reader here, an invalidation could occur
                // between grabbing the locks. If that happened, and if the task is "outdated" or
                // doesn't have the dependency edge yet, the invalidation would be lost.
                //
                // The reader's forward edge tells whether the reverse edge exists: an edge from the
                // reader's previous execution (outdated) or an earlier read in this execution
                // already has one, so only a new edge adds it.
                let target = CellRef {
                    task: task_id,
                    cell,
                };
                match key {
                    None => {
                        if !reader_task.remove_outdated_cell_dependencies(&target)
                            && reader_task.add_cell_dependencies(target)
                        {
                            task.push_cell_dependents(reverse);
                        }
                    }
                    Some(key) => {
                        if !reader_task.remove_outdated_cell_dependencies_keyed(&(target, key))
                            && reader_task.add_cell_dependencies_keyed((target, key))
                        {
                            task.add_keyed_cell_dependent((reverse, key));
                        }
                    }
                }
                drop(task);
                drop(reader_task);
            }
        }

        let ReadCellOptions {
            tracking,
            final_read_hint,
        } = options;

        let mut ctx = self.execute_context(turbo_tasks);
        let need_reader_task = reader.and_then(|reader_id| {
            (self.should_track_dependencies()
                && !matches!(tracking, ReadCellTracking::Untracked)
                && reader_id != task_id)
                .then_some(reader_id)
        });
        if let Some(deferred) = &self.deferred_edges
            && !final_read_hint
            // Provisional dependencies are refined right away, which needs the reverse edge.
            && tracking.key().is_none_or(|key| !key.is_provisional())
            // Deferring only pays off when the read task is contended: otherwise the normal path
            // is cheaper.
            && (self.defer_uncontended_reads.load(Ordering::Relaxed)
                || self.storage.is_locked(task_id))
            && let Some(content) = self.try_read_task_cell_with_deferred_edge(
                &mut ctx,
                deferred,
                task_id,
                // Only a tracked read of existing content adds an edge.
                need_reader_task.filter(|_| tracking.should_track(false)),
                cell,
                tracking.key(),
            )
        {
            return Ok(ReadOutcome::Value(TypedCellContent(
                cell.type_id(),
                CellContent(Some(content)),
            )));
        }
        let Some((mut task, reader_task)) =
            lock_task_and_optional_reader(&mut ctx, task_id, need_reader_task)
        else {
            return Err(collected_task_read_error(task_id, "read_task_cell"));
        };

        let content = if final_read_hint {
            task.remove_cell_data(&cell, &get_value_type(cell.type_id()).persistence)
        } else {
            task.get_cell_data(&cell).cloned()
        };
        if let Some(content) = content {
            if tracking.should_track(false) {
                add_cell_dependency(task_id, task, reader, reader_task, cell, tracking.key());
            }
            return Ok(ReadOutcome::Value(TypedCellContent(
                cell.type_id(),
                CellContent(Some(content)),
            )));
        }

        let in_progress = task.get_in_progress();
        if matches!(
            in_progress,
            Some(InProgressState::InProgress(..) | InProgressState::Scheduled { .. })
        ) {
            // Tell the reader whether the task is merely queued (it may take it over and execute it
            // itself) or already being executed by a worker (it can only wait).
            let started = matches!(in_progress, Some(InProgressState::InProgress(..)));
            let listener = self
                .listen_to_cell(&mut task, task_id, need_reader_task, &reader_task, cell)
                .0;
            return Ok(if started {
                ReadOutcome::InProgress(listener)
            } else {
                ReadOutcome::Scheduled(listener)
            });
        }
        let is_cancelled = matches!(in_progress, Some(InProgressState::Canceled));

        // Check cell index range (cell might not exist at all)
        let max_id = task.get_cell_type_max_index(&cell.type_id()).copied();
        let Some(max_id) = max_id else {
            let task_desc = task.get_task_description();
            if tracking.should_track(true) {
                add_cell_dependency(task_id, task, reader, reader_task, cell, tracking.key());
            }
            bail!(
                "Cell {cell:?} no longer exists in task {task_desc} (no cell of this type exists)",
            );
        };
        if cell.index() >= max_id {
            let task_desc = task.get_task_description();
            if tracking.should_track(true) {
                add_cell_dependency(task_id, task, reader, reader_task, cell, tracking.key());
            }
            bail!("Cell {cell:?} no longer exists in task {task_desc} (index out of bounds)");
        }

        // Cell should exist, but data was dropped or is not serializable. We need to recompute the
        // task to get the cell content.

        // Bail early if the task was cancelled — no point in registering a listener
        // on a task that won't execute again.
        if is_cancelled {
            bail!("{} was canceled", task.get_task_description());
        }

        // Listen to the cell and potentially schedule the task
        let (listener, new_listener) =
            self.listen_to_cell(&mut task, task_id, need_reader_task, &reader_task, cell);
        drop(reader_task);
        if !new_listener {
            // Somebody else is already waiting for this cell, so the task is being taken care of.
            return Ok(ReadOutcome::InProgress(listener));
        }

        let _span = tracing::trace_span!(
            "recomputation",
            cell_type = get_value_type(cell.type_id()).ty.global_name,
            cell_index = cell.index()
        )
        .entered();

        let _ = task.add_scheduled(
            TaskExecutionReason::CellNotAvailable,
            EventDescription::new(|| task.get_task_desc_fn()),
        );
        ctx.schedule_task(&task, TaskPriority::Recomputation);

        Ok(ReadOutcome::Scheduled(listener))
    }

    fn drop_task_cell_content_hint(
        &self,
        task_id: TaskId,
        cell: CellId,
        turbo_tasks: &TurboTasks<TurboTasksBackend>,
    ) -> Result<()> {
        let mut ctx = self.execute_context(turbo_tasks);
        // The caller can hold a reference to a cell of a task that GC collected while it was
        // executing (e.g. its parent dropped both). Fail like a read of that cell would.
        let Some(mut task) = ctx.try_task(task_id, TaskDataCategory::Data) else {
            return Err(collected_task_read_error(
                task_id,
                "drop_task_cell_content_hint",
            ));
        };
        // Only drop the content, if it's there. A later read recomputes the task, exactly like
        // after a `final_read_hint` read.
        let _ = task.remove_cell_data(&cell, &get_value_type(cell.type_id()).persistence);
        Ok(())
    }

    /// Refines the [`CellKeyKind::Provisional`] dependency of `reader` on `cell` of `task_id`
    /// (created by a `Vc::keyed_reader()` or `Vc::lazy_reader()` read): it's replaced with
    /// [`CellKeyKind::Hash`] dependencies on `keys`. With no `keys` (an unaccessed
    /// `LazyReadRef`), it's removed.
    ///
    /// When the cell content is currently missing (e.g. while `update_cell` invalidates its
    /// dependents), the [`CellKeyKind::Provisional`] dependency is kept, conservatively depending
    /// on the whole cell.
    ///
    /// Fails when the cell's task no longer exists. GC doesn't wait for executions to finish, and
    /// it ignores cell dependents, so it collects the task of a cell that `reader` is still using
    /// when the task's parent drops it. That usually means `reader` is being dropped by its own
    /// parent as well, so the caller fails the execution.
    ///
    /// [`CellKeyKind::Provisional`]: turbo_tasks::CellKeyKind::Provisional
    /// [`CellKeyKind::Hash`]: turbo_tasks::CellKeyKind::Hash
    fn refine_provisional_cell_dependency(
        &self,
        task_id: TaskId,
        cell: CellId,
        reader: TaskId,
        id: u32,
        keys: impl IntoIterator<Item = CellKey, IntoIter: Clone>,
        turbo_tasks: &TurboTasks<TurboTasksBackend>,
    ) -> Result<()> {
        if !self.should_track_dependencies() || reader == task_id {
            return Ok(());
        }
        let mut ctx = self.execute_context(turbo_tasks);
        let target = CellRef {
            task: task_id,
            cell,
        };
        let provisional = CellKey::provisional(id);
        // GC removed both halves of the edge when it collected the task. Drop the reader's half
        // anyway, so nothing is left behind if it didn't. Checking existence first is race-free:
        // the context excludes GC until it's dropped, and if `task_pair_upgrade` has to relock the
        // task, it restores it when it was evicted in between.
        let Some(task) = ctx.try_task(task_id, TaskDataCategory::All) else {
            let mut reader_task = ctx.task(reader, TaskDataCategory::Data);
            reader_task.remove_cell_dependencies_keyed(&(target, provisional));
            reader_task.remove_outdated_cell_dependencies_keyed(&(target, provisional));
            return Err(collected_task_read_error(
                task_id,
                "refine_provisional_cell_dependency",
            ));
        };
        let (mut task, mut reader_task) =
            ctx.task_pair_upgrade(task, reader, TaskDataCategory::All);
        let immutable = task.immutable() && !cfg!(feature = "verify_immutable");
        if !immutable && !task.cell_data_contains(&cell) {
            return Ok(());
        }
        let reverse = CellRef { task: reader, cell };
        task.remove_keyed_cell_dependent(&(reverse, provisional));
        reader_task.remove_cell_dependencies_keyed(&(target, provisional));
        reader_task.remove_outdated_cell_dependencies_keyed(&(target, provisional));
        // Immutable tasks never need dependency edges and can never be invalidated.
        if immutable {
            return Ok(());
        }
        // Many readers can refine their dependencies on the same cell at once, all serialized on
        // the owner task's lock. So the owner side is updated first, and the owner is released
        // before the reader side is updated. The reader stays locked until its side is complete:
        // an `update_cell` that collects the new owner-side edges in the meantime blocks on the
        // reader, and then finds the edges on the reader side as well (see the same ordering in
        // `add_cell_dependency` of `try_read_task_cell`). The keys are iterated once per side, so
        // they don't need to be buffered.
        //
        // Only a new forward edge needs its reverse edge, see `try_read_task_cell`. While the
        // reader is locked, its edges can't change, so the owner side can decide that from the
        // reader side without changing it yet. This relies on `keys` being distinct: the
        // forward edges are only added after the owner pass, so a duplicate key would push its
        // reverse edge twice.
        reader_task.cell_dependencies_keyed_inflate();
        let keys = keys.into_iter();
        for key in keys.clone() {
            if !reader_task.outdated_cell_dependencies_keyed_contains(&(target, key))
                && !reader_task.cell_dependencies_keyed_contains(&(target, key))
            {
                task.add_keyed_cell_dependent((reverse, key));
            }
        }
        drop(task);
        for key in keys {
            if !reader_task.remove_outdated_cell_dependencies_keyed(&(target, key)) {
                let _ = reader_task.add_cell_dependencies_keyed((target, key));
            }
        }
        Ok(())
    }

    /// Converts all [`CellKeyKind::Provisional`] dependencies of `reader` that are still present
    /// into normal (full) cell dependencies. Called when an execution of `reader` that made
    /// `Vc::keyed_reader()` or `Vc::lazy_reader()` reads completes, as the ids are only meaningful
    /// within that execution.
    ///
    /// They remain for accessed `LazyReadRef`s, when a `KeyedReadRef` or `LazyReadRef` wasn't
    /// dropped within the execution (the manager then panics after the execution completed, but
    /// the dependencies are still kept consistent), or when their refinement was refused (see
    /// `refine_provisional_cell_dependency`).
    ///
    /// A concurrent `update_cell` that collected the [`CellKeyKind::Provisional`] dependent before
    /// the conversion still invalidates `reader`, as it always invalidates collected
    /// [`CellKeyKind::Provisional`] dependents.
    ///
    /// Unlike [`Self::refine_provisional_cell_dependency`], which narrows a dependency to
    /// [`CellKeyKind::Hash`] dependencies and refuses while the cell content is missing, this
    /// doesn't depend on the cell content and converts to a full dependency (or just removes the
    /// edge when the cell's task is immutable), so it can't reuse that method.
    ///
    /// [`CellKeyKind::Provisional`]: turbo_tasks::CellKeyKind::Provisional
    /// [`CellKeyKind::Hash`]: turbo_tasks::CellKeyKind::Hash
    fn convert_remaining_provisional_cell_dependencies_at_task_completion(
        &self,
        ctx: &mut ExecuteContext<'_>,
        reader: TaskId,
    ) {
        let remaining: SmallVec<[(CellRef, CellKey); 4]> = ctx
            .task(reader, TaskDataCategory::Data)
            .iter_cell_dependencies_keyed()
            .filter(|(_, key)| key.is_provisional())
            .collect();
        for (target, key) in remaining {
            let reverse = CellRef {
                task: reader,
                cell: target.cell,
            };
            if target.task == reader {
                // Not expected (reads of own cells aren't tracked), but don't leave it behind.
                let mut reader_task = ctx.task(reader, TaskDataCategory::All);
                reader_task.remove_cell_dependencies_keyed(&(target, key));
                reader_task.remove_keyed_cell_dependent(&(reverse, key));
                continue;
            }
            let (mut task, mut reader_task) =
                ctx.task_pair(target.task, reader, TaskDataCategory::All);
            task.remove_keyed_cell_dependent(&(reverse, key));
            reader_task.remove_cell_dependencies_keyed(&(target, key));
            // Immutable tasks never need dependency edges and can never be invalidated.
            if task.immutable() && !cfg!(feature = "verify_immutable") {
                continue;
            }
            // Only a new forward edge needs its reverse edge, see `try_read_task_cell`.
            if !reader_task.remove_outdated_cell_dependencies(&target)
                && reader_task.add_cell_dependencies(target)
            {
                task.push_cell_dependents(reverse);
            }
        }
    }

    fn listen_to_cell(
        &self,
        task: &mut TaskGuard<'_>,
        task_id: TaskId,
        reader: Option<TaskId>,
        reader_task: &Option<TaskGuard<'_>>,
        cell: CellId,
    ) -> (EventListener, bool) {
        let note = || {
            let reader_desc = reader_task.as_ref().map(|r| r.get_task_desc_fn());
            move || {
                if let Some(reader_desc) = reader_desc.as_ref() {
                    format!("try_read_task_cell (in progress) from {}", (reader_desc)())
                } else if let Some(reader_id) = reader {
                    format!("try_read_task_cell (in progress) from {reader_id:?}")
                } else {
                    "try_read_task_cell (in progress, untracked)".to_string()
                }
            }
        };
        if let Some(in_progress) = task.get_in_progress_cells(&cell) {
            // Someone else is already computing the cell
            let listener = in_progress.event.listen_with_note(note);
            return (listener, false);
        }
        let in_progress = InProgressCellState::new(task_id, cell);
        let listener = in_progress.event.listen_with_note(note);
        let old = task.insert_in_progress_cells(cell, in_progress);
        debug_assert!(old.is_none(), "InProgressCell already exists");
        (listener, true)
    }

    /// Runs a persistence cycle
    ///
    /// Returns `None` if the cycle was skipped: persisting is disabled after an earlier failure, or
    /// operations were active and the reason doesn't
    /// [wait for them](SnapshotReason::waits_for_operations). Otherwise returns
    /// `(snapshot_start, had_new_data, gc_outcome)`. `gc_outcome` is `None` when GC is
    /// disabled; it is returned rather than stashed on `self` so a test can inspect the pass it
    /// just triggered without the backend carrying test-only state. Production reads the same
    /// numbers off the `gc` span.
    ///
    /// A failure (an error or a panic) disables persisting for the rest of the session: later
    /// calls return `None` without starting a snapshot or GC.
    #[allow(clippy::type_complexity, reason = "only used for tests")]
    fn snapshot_and_persist(
        &self,
        parent_span: Option<tracing::Id>,
        reason: SnapshotReason,
        turbo_tasks: &TurboTasks<TurboTasksBackend>,
    ) -> Result<Option<(Instant, bool, Option<(GcStats, GcPassResult)>)>> {
        // Serialize snapshots and GC for the entire persistence cycle.
        let mut status = self.snapshot_in_progress.lock();
        if *status == LastPersistenceStatus::Failed {
            return Ok(None);
        }
        // Mark the cycle failed up front and only reset it on success: encoding failures panic,
        // and a panic unwinds past any post-call check (`parking_lot` mutexes don't poison).
        *status = LastPersistenceStatus::Failed;
        let result = self.snapshot_and_persist_locked(parent_span, reason, turbo_tasks);
        if result.is_ok() {
            *status = LastPersistenceStatus::Ok;
        }
        result
    }

    /// [`Self::snapshot_and_persist`], called while holding `snapshot_in_progress`.
    #[allow(clippy::type_complexity, reason = "only used for tests")]
    fn snapshot_and_persist_locked(
        &self,
        parent_span: Option<tracing::Id>,
        reason: SnapshotReason,
        turbo_tasks: &TurboTasks<TurboTasksBackend>,
    ) -> Result<Option<(Instant, bool, Option<(GcStats, GcPassResult)>)>> {
        let snapshot_span =
            tracing::trace_span!(parent: parent_span.clone(), "snapshot", reason = reason.as_str())
                .entered();

        // One exclusion covers the GC pass and the snapshot that follows it, so the collected
        // tasks' tombstones (derived from the `deleted` flag) ride this same commit and no
        // operation can observe a collected task in between.
        let start = Instant::now();
        // SystemTime for wall-clock timestamps in trace events (milliseconds
        // since epoch). Instant is monotonic but has no defined epoch, so it
        // can't be used for cross-process trace correlation.
        let wall_start = SystemTime::now();
        let snapshot_phase = if reason.waits_for_operations() {
            self.snapshot_coord
                .begin_snapshot(|slow| Self::report_slow_settle_for_snapshot(turbo_tasks, slow))
        } else {
            match self.snapshot_coord.try_begin_snapshot() {
                Some(phase) => phase,
                None => return Ok(None),
            }
        };
        // Apply all deferred reverse edges while no operation runs, so the snapshot (and GC) sees
        // both halves of every dependency edge. See `deferred_edges`.
        self.flush_deferred_edges_excluded(turbo_tasks, &snapshot_phase);
        let (gc_elapsed, gc_roots_to_persist, gc_outcome) = if self.gc_enabled {
            let gc_span = tracing::info_span!(
                "gc",
                stats = tracing::field::Empty,
                interrupted = tracing::field::Empty
            )
            .entered();
            let (stats, result, roots) =
                self.gc_collect(turbo_tasks, &snapshot_phase, reason.gc_is_interruptible());
            gc_span.record("stats", display(&stats));
            gc_span.record("interrupted", result.interrupted);
            if result.interrupted {
                // If we were interrupted also abandon the persistence loop.
                // This ensures that we don't persist roots that were not completely validated.
                drop(snapshot_phase);
                drop(gc_span);
                return Ok(Some((start, false, Some((stats, result)))));
            }
            (Some(start.elapsed()), roots, Some((stats, result)))
        } else {
            (None, None, None)
        };

        debug_assert!(self.should_persist());

        let snapshot_guard = self.storage.start_snapshot();

        let snapshot_time = Instant::now();

        #[cfg(feature = "print_cache_item_size")]
        #[derive(Default)]
        struct TaskCacheStats {
            data: usize,
            #[cfg(feature = "print_cache_item_size_with_compressed")]
            data_compressed: usize,
            data_count: usize,
            meta: usize,
            #[cfg(feature = "print_cache_item_size_with_compressed")]
            meta_compressed: usize,
            meta_count: usize,
            upper_count: usize,
            collectibles_count: usize,
            aggregated_collectibles_count: usize,
            children_count: usize,
            followers_count: usize,
            collectibles_dependents_count: usize,
            aggregated_dirty_containers_count: usize,
            output_size: usize,
        }
        /// Formats a byte size, optionally including the compressed size when the
        /// `print_cache_item_size_with_compressed` feature is enabled.
        #[cfg(feature = "print_cache_item_size")]
        struct FormatSizes {
            size: usize,
            #[cfg(feature = "print_cache_item_size_with_compressed")]
            compressed_size: usize,
        }
        #[cfg(feature = "print_cache_item_size")]
        impl std::fmt::Display for FormatSizes {
            fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
                use turbo_tasks::util::FormatBytes;
                #[cfg(feature = "print_cache_item_size_with_compressed")]
                {
                    write!(
                        f,
                        "{} ({} compressed)",
                        FormatBytes(self.size),
                        FormatBytes(self.compressed_size)
                    )
                }
                #[cfg(not(feature = "print_cache_item_size_with_compressed"))]
                {
                    write!(f, "{}", FormatBytes(self.size))
                }
            }
        }
        #[cfg(feature = "print_cache_item_size")]
        impl TaskCacheStats {
            #[cfg(feature = "print_cache_item_size_with_compressed")]
            fn compressed_size(data: &[u8]) -> usize {
                lz4_flex::block::compress(data).len()
            }

            fn add_data(&mut self, data: &[u8]) {
                self.data += data.len();
                #[cfg(feature = "print_cache_item_size_with_compressed")]
                {
                    self.data_compressed += Self::compressed_size(data);
                }
                self.data_count += 1;
            }

            fn add_meta(&mut self, data: &[u8]) {
                self.meta += data.len();
                #[cfg(feature = "print_cache_item_size_with_compressed")]
                {
                    self.meta_compressed += Self::compressed_size(data);
                }
                self.meta_count += 1;
            }

            fn add_counts(&mut self, stats: &crate::backing_storage::SnapshotItemStats) {
                let counts = &stats.counts;
                self.upper_count += counts.upper;
                self.collectibles_count += counts.collectibles;
                self.aggregated_collectibles_count += counts.aggregated_collectibles;
                self.children_count += counts.children;
                self.followers_count += counts.followers;
                self.collectibles_dependents_count += counts.collectibles_dependents;
                self.aggregated_dirty_containers_count += counts.aggregated_dirty_containers;
                self.output_size += stats.output_size;
            }

            /// Returns the primary sort key: compressed total when
            /// `print_cache_item_size_with_compressed` is enabled, raw total otherwise.
            fn sort_key(&self) -> usize {
                #[cfg(feature = "print_cache_item_size_with_compressed")]
                {
                    self.data_compressed + self.meta_compressed
                }
                #[cfg(not(feature = "print_cache_item_size_with_compressed"))]
                {
                    self.data + self.meta
                }
            }

            fn format_total(&self) -> FormatSizes {
                FormatSizes {
                    size: self.data + self.meta,
                    #[cfg(feature = "print_cache_item_size_with_compressed")]
                    compressed_size: self.data_compressed + self.meta_compressed,
                }
            }

            fn format_data(&self) -> FormatSizes {
                FormatSizes {
                    size: self.data,
                    #[cfg(feature = "print_cache_item_size_with_compressed")]
                    compressed_size: self.data_compressed,
                }
            }

            fn format_avg_data(&self) -> FormatSizes {
                FormatSizes {
                    size: self.data.checked_div(self.data_count).unwrap_or(0),
                    #[cfg(feature = "print_cache_item_size_with_compressed")]
                    compressed_size: self
                        .data_compressed
                        .checked_div(self.data_count)
                        .unwrap_or(0),
                }
            }

            fn format_meta(&self) -> FormatSizes {
                FormatSizes {
                    size: self.meta,
                    #[cfg(feature = "print_cache_item_size_with_compressed")]
                    compressed_size: self.meta_compressed,
                }
            }

            fn format_avg_meta(&self) -> FormatSizes {
                FormatSizes {
                    size: self.meta.checked_div(self.meta_count).unwrap_or(0),
                    #[cfg(feature = "print_cache_item_size_with_compressed")]
                    compressed_size: self
                        .meta_compressed
                        .checked_div(self.meta_count)
                        .unwrap_or(0),
                }
            }
        }
        #[cfg(feature = "print_cache_item_size")]
        let task_cache_stats: Mutex<FxHashMap<_, TaskCacheStats>> =
            Mutex::new(FxHashMap::default());

        // Encode each task's captured categories (`category`). Only categories with `modified` set
        // are captured, meaning the category was actually dirtied. Categories restored from disk
        // but never modified don't need re-persisting since the on-disk version is still valid.
        // Captured tasks that were modified again before being persisted were already encoded by
        // `track_modification` (see `Storage::snapshots`), and are yielded without calling this.
        // Roots in the map are protected by their TTL, so a collectible one is still persisted.
        #[cfg(debug_assertions)]
        let gc_protected_roots: FxHashSet<TaskId> = if !self.gc_enabled {
            FxHashSet::default()
        } else if let Some(roots) = &gc_roots_to_persist {
            roots.iter().map(|(id, _)| *id).collect()
        } else {
            self.backing_storage
                .roots()
                .unwrap_or_else(|e| {
                    self.backing_storage
                        .panic_on_read_error("reading gc roots should not fail", e)
                })
                .into_iter()
                .map(|(id, _)| id)
                .collect()
        };
        let process = |task_id: TaskId,
                       inner: &TaskStorage,
                       category: TaskDataCategory,
                       buffer: &mut TurboBincodeBuffer| {
            #[cfg(debug_assertions)]
            debug_assert!(
                !self.gc_enabled
                    || inner.flags.deleted()
                    || !inner.gc_collectible()
                    || gc_protected_roots.contains(&task_id),
                "tasks scheduled for persistent must not be collectible, this implies a missed \
                 task during GC"
            );
            encode_snapshot_item(task_id, inner, category, buffer).unwrap_or_else(|err| {
                panic!(
                    "Serializing task {} failed: {:?}",
                    self.debug_get_task_description(task_id),
                    err
                )
            })
        };

        // Called for every item persisted, including the ones encoded by `track_modification`.
        // The stats were captured when the item was encoded.
        let inspect_snapshot_item = |item: &SnapshotItem| {
            #[cfg(feature = "print_cache_item_size")]
            if let SnapshotItem::Put {
                meta, data, stats, ..
            } = item
                && (meta.is_some() || data.is_some())
            {
                let mut task_cache_stats = task_cache_stats.lock();
                let entry = task_cache_stats.entry(stats.task_name.clone()).or_default();
                entry.add_counts(stats);
                if let Some(meta) = meta {
                    entry.add_meta(meta);
                }
                if let Some(data) = data {
                    entry.add_data(data);
                }
            }
            #[cfg(not(feature = "print_cache_item_size"))]
            let _ = item;
        };

        // The scan captures the modified tasks, so it needs the exclusion (`snapshot_phase`).
        // Encoding happens later, in the returned iterators, after the exclusion ends.
        let task_snapshots = self.storage.take_snapshot(
            &snapshot_phase,
            snapshot_guard,
            &process,
            &inspect_snapshot_item,
            reason.drain_entries(),
        );
        drop(snapshot_phase);

        drop(snapshot_span);
        let snapshot_duration = start.elapsed();
        let task_count = task_snapshots.len();

        if task_snapshots.is_empty() && gc_roots_to_persist.is_none() {
            // No task was modified since the last snapshot (or every modified task was both new
            // and deleted), so there is nothing to write.
            return Ok(Some((snapshot_time, false, gc_outcome)));
        }

        let persist_start = Instant::now();
        let span = tracing::info_span!(
            parent: parent_span,
            "persist",
            reason = reason.as_str(),
            snapshot_meta = tracing::field::Empty,
        )
        .entered();
        // Tasks were already consumed by take_snapshot, so a future snapshot
        // would not re-persist them — returning an error signals to the caller
        // that further persist attempts would corrupt the task graph in storage.
        let snapshot_meta = self
            .backing_storage
            .save_snapshot(gc_roots_to_persist, task_snapshots)?;
        span.record("snapshot_meta", display(snapshot_meta));

        #[cfg(feature = "print_cache_item_size")]
        {
            let mut task_cache_stats = task_cache_stats
                .into_inner()
                .into_iter()
                .collect::<Vec<_>>();
            if !task_cache_stats.is_empty() {
                use turbo_tasks::util::FormatBytes;

                use crate::utils::markdown_table::print_markdown_table;

                task_cache_stats.sort_unstable_by(|(key_a, stats_a), (key_b, stats_b)| {
                    (stats_b.sort_key(), key_b).cmp(&(stats_a.sort_key(), key_a))
                });

                println!(
                    "Task cache stats: {}",
                    FormatSizes {
                        size: task_cache_stats
                            .iter()
                            .map(|(_, s)| s.data + s.meta)
                            .sum::<usize>(),
                        #[cfg(feature = "print_cache_item_size_with_compressed")]
                        compressed_size: task_cache_stats
                            .iter()
                            .map(|(_, s)| s.data_compressed + s.meta_compressed)
                            .sum::<usize>()
                    },
                );

                print_markdown_table(
                    [
                        "Task",
                        " Total Size",
                        " Data Size",
                        " Data Count x Avg",
                        " Data Count x Avg",
                        " Meta Size",
                        " Meta Count x Avg",
                        " Meta Count x Avg",
                        " Uppers",
                        " Coll",
                        " Agg Coll",
                        " Children",
                        " Followers",
                        " Coll Deps",
                        " Agg Dirty",
                        " Output Size",
                    ],
                    task_cache_stats.iter(),
                    |(task_desc, stats)| {
                        [
                            task_desc.to_string(),
                            format!(" {}", stats.format_total()),
                            format!(" {}", stats.format_data()),
                            format!(" {} x", stats.data_count),
                            format!("{}", stats.format_avg_data()),
                            format!(" {}", stats.format_meta()),
                            format!(" {} x", stats.meta_count),
                            format!("{}", stats.format_avg_meta()),
                            format!(" {}", stats.upper_count),
                            format!(" {}", stats.collectibles_count),
                            format!(" {}", stats.aggregated_collectibles_count),
                            format!(" {}", stats.children_count),
                            format!(" {}", stats.followers_count),
                            format!(" {}", stats.collectibles_dependents_count),
                            format!(" {}", stats.aggregated_dirty_containers_count),
                            format!(" {}", FormatBytes(stats.output_size)),
                        ]
                    },
                );
            }
        }

        let elapsed = start.elapsed();
        let persist_duration = persist_start.elapsed();
        // avoid spamming the event queue with information about fast operations
        if elapsed > Duration::from_secs(10) {
            turbo_tasks.send_compilation_event(Arc::new(TimingEvent::new(
                "Finished writing to filesystem cache".to_string(),
                elapsed,
            )));
        }

        let (persist_wall_start, persist_wall_duration) = if let Some(gc_elapsed) = gc_elapsed {
            turbo_tasks.send_compilation_event(Arc::new(TraceEvent::new_with_duration(
                "turbopack-gc",
                wall_start,
                gc_elapsed,
                serde_json::json!([]),
            )));
            (wall_start + gc_elapsed, elapsed.saturating_sub(gc_elapsed))
        } else {
            (wall_start, elapsed)
        };
        turbo_tasks.send_compilation_event(Arc::new(TraceEvent::new_with_duration(
            "turbopack-persistence",
            persist_wall_start,
            persist_wall_duration,
            serde_json::json!([
                ["reason", reason.as_str()],
                [
                    "snapshot_duration_ms",
                    snapshot_duration.as_secs_f64() * 1000.0,
                ],
                [
                    "persist_duration_ms",
                    persist_duration.as_secs_f64() * 1000.0,
                ],
                ["task_count", task_count],
                ["bytes_written", snapshot_meta.bytes_written,],
                ["bytes_deleted", snapshot_meta.bytes_deleted,]
            ]),
        )));

        Ok(Some((snapshot_time, true, gc_outcome)))
    }

    fn startup(&self, turbo_tasks: &TurboTasks<TurboTasksBackend>) {
        // Only when it should write regularly to the storage, we schedule the initial snapshot
        // job.
        if matches!(self.options.storage_mode, Some(StorageMode::ReadWrite)) {
            // Schedule the snapshot job
            let _span = trace_span!("persisting background job").entered();
            let _span = tracing::info_span!("thread").entered();
            turbo_tasks.schedule_backend_background_job(TurboTasksBackendJob::Snapshot);
        }
    }

    fn stopping(&self) {
        // modify via a write guard so we synchronize with top level calls into try_execute_context
        *self.stopping.write() = true;
        self.activity.publish_stopping();
    }

    #[allow(unused_variables)]
    fn stop(&self, turbo_tasks: &TurboTasks<TurboTasksBackend>) {
        // `stopping` has already published `Stopping`, which makes a concurrent idle verification
        // pass bail out.
        #[cfg(feature = "verify_aggregation_graph")]
        {
            self.verify_aggregation_graph(turbo_tasks, false);
            // Storage is still alive here and no new aggregation updates can start.
            self.verify_aggregation_edges();
        }
        // eagerly drop the task cache before persisting
        self.storage.drop_task_cache();
        if self.should_persist()
            && let Err(err) =
                self.snapshot_and_persist(Span::current().into(), SnapshotReason::Stop, turbo_tasks)
        {
            // We don't treat this as a failure, just warn that the cache is broken and keep going.
            eprintln!("WARNING: Saving the filesystem cache failed:\n    {err:#}");
        }
        self.storage.drop_contents();
        // Do final cleanup, this is best effort and unfailable
        self.backing_storage.shutdown();
    }

    #[allow(unused_variables)]
    fn idle_start(&self, turbo_tasks: &TurboTasks<TurboTasksBackend>) {
        self.activity.publish_idle_state(|| turbo_tasks.is_idle());

        // Apply buffered dependency edges while idle, so a later change finds them in the tasks
        // instead of scanning the buffers.
        if self.deferred_edges.as_ref().is_some_and(|d| !d.is_empty())
            && let Some(mut ctx) = self.try_execute_context(turbo_tasks)
        {
            self.flush_all_deferred_edges(&mut ctx);
        }

        #[cfg(feature = "verify_aggregation_graph")]
        {
            use tokio::select;

            // The spawned task reaches the backend through the pinned `turbo_tasks` handle
            // rather than cloning `self`: pinning keeps the `TurboTasks` (and therefore the
            // backend it owns) alive for the task's lifetime.
            let turbo_tasks = turbo_tasks.pin();
            tokio::task::spawn(async move {
                let backend = &turbo_tasks.backend();
                let mut activity = backend.activity.subscribe();
                select! {
                    _ = tokio::time::sleep(Duration::from_secs(5)) => {
                        // do nothing
                    }
                    // Checks the current value first, so this also returns if we are already
                    // busy or stopping.
                    _ = activity.wait_for(|activity| !activity.is_idle()) => {
                        return;
                    }
                }
                // If both branches were ready, the walk itself stops once it sees we're no
                // longer idle.
                backend.verify_aggregation_graph(&turbo_tasks, true);
            });
        }
    }

    fn idle_end(&self, turbo_tasks: &TurboTasks<TurboTasksBackend>) {
        self.activity.publish_idle_state(|| turbo_tasks.is_idle());
    }

    fn get_or_create_task(
        &self,
        native_fn: &'static NativeFunction,
        this: Option<RawVc>,
        arg: &mut dyn DynTaskInputsStorage,
        parent_task: Option<TaskId>,
        persistence: TaskPersistence,
        turbo_tasks: &TurboTasks<TurboTasksBackend>,
    ) -> TaskId {
        let transient = matches!(persistence, TaskPersistence::Transient);

        if transient
            && let Some(parent_task) = parent_task
            && !parent_task.is_transient()
        {
            let task_type = arg.take_task_type(native_fn, this);
            self.panic_persistent_calling_transient(
                self.debug_get_task_description(parent_task),
                Some(&task_type),
            );
        }

        let is_root = native_fn.is_root;

        // Compute hash and shard index once from borrowed components (no heap allocation).
        let arg_ref = arg.as_ref();
        let hash = CachedTaskType::hash_from_components(
            self.storage.task_cache.hasher(),
            native_fn,
            this,
            arg_ref,
        );
        // Locate the shard once so that the read-only lookup and any
        // write-lock retry below share the same reference (saves a modulo +
        // memory lookup on the miss path).
        let shard = get_shard(&self.storage.task_cache, hash);

        let mut ctx = self.execute_context(turbo_tasks);
        let mut created_new = false;
        // Step 1: Fast read-only cache lookup (read lock, no allocation).
        // Use a read lock rather than a write lock to avoid contention. connect_child
        // may re-enter task_cache with a write lock, so we must not hold a write lock here.
        if let Some(task_id) =
            get_in_shard(shard, hash, |k| k.eq_components(native_fn, this, arg_ref))
        {
            self.track_cache_hit_by_fn(native_fn);
            connect_child(
                parent_task,
                task_id,
                /* release_construction_ref */ false,
                ctx,
            );
            return task_id;
        }

        // Step 2: Check backing storage using borrowed components (no box needed yet).

        // Task exists in backing storage.
        // We only need to insert it into the in-memory cache.
        let task_id = if !transient
            && let Some((task_id, stored_type)) = ctx.task_by_type(native_fn, this, arg_ref)
        {
            self.track_cache_hit_by_fn(native_fn);
            // Step 3a: Insert into in-memory cache using the pre-located shard.
            // Use the existing Arc from storage to avoid a duplicate allocation.
            with_entry_in_shard(
                shard,
                self.storage.task_cache.hasher(),
                hash,
                arg,
                |k, arg| k.eq_components(native_fn, this, arg.as_ref()),
                |entry, _arg| {
                    if let Entry::Vacant(entry) = entry {
                        entry.insert((stored_type, task_id));
                    }
                },
            );
            task_id
        } else {
            let (task_id, created) = with_entry_in_shard(
                shard,
                self.storage.task_cache.hasher(),
                hash,
                arg,
                |k, arg| k.eq_components(native_fn, this, arg.as_ref()),
                |entry, arg| match entry {
                    Entry::Occupied(entry) => {
                        // Another thread beat us to creating this task — use their task_id.
                        // They will handle logging the new task as modified.
                        (entry.get().1, false)
                    }
                    Entry::Vacant(entry) => {
                        // Only now do we force the allocation: the argument is moved from its typed
                        // storage (the caller's stack, or a resolve task's future) into the new
                        // task type.
                        let task_type = arg.take_task_type(native_fn, this);
                        let task_id = if transient {
                            self.transient_task_id_factory.get()
                        } else {
                            self.persisted_task_id_factory.get()
                        };
                        // Initialize storage BEFORE making task_id visible in the cache.
                        // This ensures any thread that reads task_id from the cache sees
                        // the storage entry already initialized (restored flags set).
                        self.storage
                            .initialize_new_task(task_id, Some(task_type.clone()));
                        entry.insert((task_type, task_id));
                        (task_id, true)
                    }
                },
            );

            // The entry closure has returned, so the task_cache shard lock is released before
            // cache tracking or aggregation updates can re-enter the backend.
            created_new = created;
            if created {
                self.track_cache_miss_by_fn(native_fn);
                // Update the aggregation number before connecting the child. We don't need this on
                // recovery paths because the aggregation number will already be set.
                if is_root {
                    AggregationUpdateQueue::run(
                        AggregationUpdateJob::UpdateAggregationNumber {
                            task_id,
                            base_aggregation_number: u32::MAX,
                            distance: None,
                        },
                        &mut ctx,
                    );
                } else if native_fn.is_session_dependent && self.should_track_dependencies() {
                    const SESSION_DEPENDENT_AGGREGATION_NUMBER: u32 = u32::MAX >> 2;
                    AggregationUpdateQueue::run(
                        AggregationUpdateJob::UpdateAggregationNumber {
                            task_id,
                            base_aggregation_number: SESSION_DEPENDENT_AGGREGATION_NUMBER,
                            distance: None,
                        },
                        &mut ctx,
                    );
                }
            } else {
                self.track_cache_hit_by_fn(native_fn);
            }

            task_id
        };

        // New tasks carry a transient ref so they survive construction. Release it while
        // connecting the task to the graph.
        connect_child(parent_task, task_id, created_new, ctx);

        task_id
    }

    fn invalidate_task(&self, task_id: TaskId, turbo_tasks: &TurboTasks<TurboTasksBackend>) {
        if !self.should_track_dependencies() {
            panic!("Dependency tracking is disabled so invalidation is not allowed");
        }
        invalidate(
            [task_id],
            #[cfg(feature = "task_dirty_cause")]
            TaskDirtyCause::Invalidator,
            self.execute_context(turbo_tasks),
        );
    }

    fn mutate_interior(
        &self,
        task_id: TaskId,
        mutate: &mut dyn FnMut() -> SmallVec<[TaskId; 4]>,
        turbo_tasks: &TurboTasks<TurboTasksBackend>,
    ) {
        // The context holds an operation open, and a snapshot waits for every open operation
        // before it persists anything. Keeping it alive until the invalidations below are done is
        // what makes the whole change atomic for persistence. A snapshot taken between marking the
        // task modified and mutating it would clear the modified flag while persisting the old
        // value, so the new value would never be persisted. One taken between mutating and
        // invalidating would persist the new value without the readers' dirty flags, so a restore
        // would reuse their stale outputs.
        let mut ctx = self.execute_context(turbo_tasks);
        // Transient tasks are never persisted, so there is nothing to keep in sync.
        if !task_id.is_transient() {
            // Eviction may run at any moment and trusts the modified flags alone, so the task must
            // be marked modified before `mutate` changes anything in memory. This also preserves
            // the old value for a snapshot that has captured the task, but not encoded it yet.
            let mut task = ctx.task(task_id, TaskDataCategory::Data);
            let _ = task.track_modification(SpecificTaskDataCategory::Data, "mutate_interior");
        }
        let invalidated = {
            let _scope = InteriorMutationScope::enter();
            mutate()
        };
        if !invalidated.is_empty() {
            // This begins nested operations. They are admitted even when a snapshot is waiting,
            // because it only closes admission once no operation is active.
            self.invalidate_tasks(&invalidated, turbo_tasks);
        }
        drop(ctx);
    }

    fn invalidate_tasks(&self, tasks: &[TaskId], turbo_tasks: &TurboTasks<TurboTasksBackend>) {
        if !self.should_track_dependencies() {
            panic!("Dependency tracking is disabled so invalidation is not allowed");
        }
        // `invalidate` checks each chunk for duplicates, but a duplicate split across two chunks
        // would only be seen here.
        debug_assert!(
            tasks.len() <= 1 || tasks.iter().collect::<FxHashSet<_>>().len() == tasks.len(),
            "invalidate_tasks() must not be called with duplicate task ids: {tasks:?}"
        );
        // Large batches are invalidated in parallel chunks. The chunks may run on other threads,
        // which don't have the calling task's state, so its priority (the parent priority of the
        // dirty tasks) is read once here and passed to every chunk.
        //
        // The tasks of all chunks are scheduled together after every chunk has propagated its dirty
        // state, so no invalidated task starts before the whole batch is visible in the aggregated
        // dirty state of its uppers (see `invalidate_without_scheduling`).
        let current_task_priority = turbo_tasks.get_current_task_priority();
        let chunks: Vec<TasksToSchedule> = parallel::map_collect_chunked(tasks, |chunk| {
            let mut ctx = self.execute_context_with_priority(turbo_tasks, current_task_priority);
            invalidate_without_scheduling(
                chunk.iter().copied(),
                // Called by `TurboTasksApi::invalidate_many*` and `mutate_interior`, i.e. batched
                // `Invalidator`s.
                #[cfg(feature = "task_dirty_cause")]
                TaskDirtyCause::Invalidator,
                &mut ctx,
            )
        });
        let to_schedule = flatten_tasks_to_schedule(chunks);
        if !to_schedule.is_empty() {
            turbo_tasks.schedule_many(&to_schedule);
        }
    }

    fn debug_get_task_description(&self, task_id: TaskId) -> String {
        let task = self.storage.access_mut(task_id);
        if let Some(value) = task.get_persistent_task_type() {
            format!("{task_id:?} {}", value)
        } else if let Some(value) = task.get_transient_task_type() {
            format!("{task_id:?} {}", value)
        } else {
            format!("{task_id:?} unknown")
        }
    }

    fn get_task_name(
        &self,
        task_id: TaskId,
        turbo_tasks: &TurboTasks<TurboTasksBackend>,
    ) -> String {
        let mut ctx = self.execute_context(turbo_tasks);
        // Diagnostic path: the caller may name any id, including one that no longer exists, so this
        // must not assert existence or create storage for a missing task.
        let Some(task) = ctx.try_task(task_id, TaskDataCategory::Data) else {
            return "unknown".to_string();
        };
        if let Some(value) = task.get_persistent_task_type() {
            value.to_string()
        } else if let Some(value) = task.get_transient_task_type() {
            value.to_string()
        } else {
            // A stale transient id may open a blank task without a type; diagnostics should not
            // panic.
            "unknown".to_string()
        }
    }

    fn debug_get_cached_task_type(&self, task_id: TaskId) -> Option<CachedTaskTypeArc> {
        let task = self.storage.access_mut(task_id);
        task.get_persistent_task_type().cloned()
    }

    fn task_execution_canceled(
        &self,
        task_id: TaskId,
        turbo_tasks: &TurboTasks<TurboTasksBackend>,
    ) {
        let mut ctx = self.execute_context(turbo_tasks);
        // Cancellation only happens during shutdown, and the task may already be gone by then:
        // e.g. it was scheduled after the foreground jobs were drained and is only picked up once
        // storage is being torn down. A task that is in neither memory nor persistent storage has
        // no state to notify or update, so skip it instead of aborting the process.
        let Some(mut task) = ctx.try_task(task_id, TaskDataCategory::All) else {
            return;
        };
        if let Some(in_progress) = task.take_in_progress() {
            match in_progress {
                InProgressState::Scheduled {
                    done_event,
                    reason: _,
                } => done_event.notify(usize::MAX),
                InProgressState::InProgress(InProgressStateInner { done_event, .. }) => {
                    done_event.notify(usize::MAX)
                }
                InProgressState::Canceled => {}
            }
        }
        // Notify any readers waiting on in-progress cells so their listeners
        // resolve and foreground jobs can finish (prevents stop_and_wait hang).
        let in_progress_cells = task.take_in_progress_cells();
        if let Some(ref cells) = in_progress_cells {
            for state in cells.values() {
                state.event.notify(usize::MAX);
            }
        }

        // Give the task a terminal output. `connect_children` treats a child with no output as
        // "not computed yet" and marks it dirty to be scheduled, which for a canceled task means
        // it stays a dirty container of its parent forever and any strongly consistent reader
        // above it never settles.
        task.set_output(OutputValue::Error(Arc::new(TaskError::Error(Box::new(
            TaskErrorItem {
                message: TurboTasksExecutionErrorMessage::PIISafe(std::borrow::Cow::Borrowed(
                    "task execution was canceled by shutdown",
                )),
                source: None,
            },
        )))));

        // Mark the cancelled task as session-dependent dirty so it will be re-executed
        // in the next session. Without this, any reader that encounters the cancelled task
        // records an error in its output. That error is persisted and would poison
        // subsequent builds. By marking the task session-dependent dirty, the next build
        // re-executes it, which invalidates dependents and corrects the stale errors.
        let data_update = if self.should_track_dependencies() && !task_id.is_transient() {
            task.update_dirty_state(Some(Dirtyness::SessionDependent))
        } else {
            None
        };

        let old = task.set_in_progress(InProgressState::Canceled);
        debug_assert!(old.is_none(), "InProgress already exists");
        drop(task);

        if let Some(data_update) = data_update {
            AggregationUpdateQueue::run(data_update, &mut ctx);
        }

        drop(in_progress_cells);
    }

    fn try_start_task_execution(
        &self,
        task_id: TaskId,
        priority: TaskPriority,
        turbo_tasks: &TurboTasks<TurboTasksBackend>,
    ) -> Option<TaskExecutionSpec<'_>> {
        let execution_reason;
        let task_type;
        #[cfg(feature = "task_dirty_cause")]
        let cause;
        {
            let mut ctx = self.execute_context(turbo_tasks);
            let mut task = ctx.task(task_id, TaskDataCategory::All);
            task_type = task.get_task_type().to_owned();
            let once_task = matches!(task_type, TaskType::Transient(ref tt) if matches!(&**tt, TransientTask::Once(_)));
            if let Some(tasks) = task.prefetch() {
                drop(task);
                ctx.prepare_tasks(tasks, "prefetch");
                task = ctx.task(task_id, TaskDataCategory::All);
            }
            let in_progress = task.take_in_progress()?;
            let InProgressState::Scheduled { done_event, reason } = in_progress else {
                let old = task.set_in_progress(in_progress);
                debug_assert!(old.is_none(), "InProgress already exists");
                return None;
            };
            execution_reason = reason;
            #[cfg(feature = "task_dirty_cause")]
            {
                cause = match task.get_dirty() {
                    Some(Dirtyness::Dirty { cause, .. }) => Some(cause.clone()),
                    _ => None,
                };
            }
            let old = task.set_in_progress(InProgressState::InProgress(Box::new(
                InProgressStateInner {
                    stale: false,
                    once_task,
                    done_event,
                    marked_as_completed: false,
                    new_children: Default::default(),
                },
            )));
            debug_assert!(old.is_none(), "InProgress already exists");

            // Make all current collectibles outdated (remove left-over outdated collectibles)
            enum Collectible {
                Current(CollectibleRef, i32),
                Outdated(CollectibleRef),
            }
            let collectibles = task
                .iter_collectibles()
                .map(|(&collectible, &value)| Collectible::Current(collectible, value))
                .chain(
                    task.iter_outdated_collectibles()
                        .map(|(collectible, _count)| Collectible::Outdated(*collectible)),
                )
                .collect::<Vec<_>>();
            for collectible in collectibles {
                match collectible {
                    Collectible::Current(collectible, value) => {
                        let _ = task.insert_outdated_collectible(collectible, value);
                    }
                    Collectible::Outdated(collectible) => {
                        if task
                            .collectibles()
                            .is_none_or(|m| m.get(&collectible).is_none())
                        {
                            task.remove_outdated_collectibles(&collectible);
                        }
                    }
                }
            }

            if self.should_track_dependencies() {
                // Make all dependencies outdated
                // We copy to outdated which allows us to detect when we drop a dependency, but we
                // keep existing dependencies in place to avoid redoing the
                // dependency registration work if we re-read them
                //
                // An empty copy is left out rather than stored: storing it adds a lazy field, and
                // so reallocates the task's lazy fields, on every execution. Most tasks have no
                // keyed or collectibles dependencies, and many have no output dependencies. A
                // missing outdated set reads as empty. A stale one, left by an execution that
                // didn't complete, is removed.
                macro_rules! make_outdated {
                    ($iter:ident, $set:ident, $take:ident) => {{
                        let mut dependencies = task.$iter().peekable();
                        if dependencies.peek().is_some() {
                            let dependencies = dependencies.collect();
                            task.$set(dependencies);
                        } else {
                            drop(dependencies);
                            task.$take();
                        }
                    }};
                }
                make_outdated!(
                    iter_cell_dependencies,
                    set_outdated_cell_dependencies,
                    take_outdated_cell_dependencies
                );
                make_outdated!(
                    iter_cell_dependencies_keyed,
                    set_outdated_cell_dependencies_keyed,
                    take_outdated_cell_dependencies_keyed
                );
                make_outdated!(
                    iter_output_dependencies,
                    set_outdated_output_dependencies,
                    take_outdated_output_dependencies
                );
                make_outdated!(
                    iter_collectibles_dependencies,
                    set_outdated_collectibles_dependencies,
                    take_outdated_collectibles_dependencies
                );
            }

            // `connect_child` looks up every child the execution connects in the previous
            // execution's `children`, which completion flattened: switch a large set to a hash
            // table for that. The completion flattens it again.
            task.children_inflate();
        }

        let (span, future, is_session_dependent) = match task_type {
            TaskType::Cached(task_type) => {
                let native_fn = task_type.native_fn();
                self.track_execution_by_fn(native_fn);
                (
                    native_fn.span(
                        task_id.persistence(),
                        execution_reason,
                        priority,
                        #[cfg(feature = "task_dirty_cause")]
                        cause.as_ref(),
                    ),
                    native_fn.execute(task_type.this(), task_type.arg()),
                    native_fn.is_session_dependent,
                )
            }
            TaskType::Transient(task_type) => {
                // `inline_execution` is recorded when a read executed this task on its own thread,
                // see `NativeFunction::span`.
                let span = tracing::trace_span!(
                    "turbo_tasks::root_task",
                    inline_execution = tracing::field::Empty
                );
                let future = match &*task_type {
                    TransientTask::Root(f) => f(),
                    TransientTask::Once(future_mutex) => take(&mut *future_mutex.lock())?,
                };
                (span, future, false)
            }
        };
        Some(TaskExecutionSpec {
            future,
            span,
            is_session_dependent,
        })
    }

    /// Returns `Some(priority)` if the task became stale during execution and needs to be
    /// re-scheduled at the given priority. The caller (turbo-tasks manager) hands it to the
    /// priority runner so re-execution doesn't inherit the original schedule priority.
    fn task_execution_completed(
        &self,
        task_id: TaskId,
        result: Result<RawVc, TurboTasksExecutionError>,
        cell_counters: &AutoMap<ValueTypeId, u32, BuildHasherDefault<FxHasher>, 8>,
        has_provisional_reads: bool,
        #[cfg(feature = "verify_determinism")] stateful: bool,
        has_invalidator: bool,
        turbo_tasks: &TurboTasks<TurboTasksBackend>,
    ) -> Option<TaskPriority> {
        // Task completion is a 3 step process:
        // 1. Remove old edges (dependencies, collectibles, children, cells) and update the
        //    aggregation number of the task and the new children.
        // 2. Connect the new children to the task (and do the relevant aggregation updates).
        // 3. Remove the in-progress state and the dirty flag (and propagate that to uppers), remove
        //    no longer existing cells and shrink the task memory. The changes to the task itself
        //    happen under one lock, so the next execution can't start before the cleanup is done.

        // The snapshot waits for this entire completion path, including its scoped child work,
        // before it observes the graph.

        // The task might be invalidated during this process, so we need to check the stale flag
        // at the start of every step.

        #[cfg(not(feature = "trace_task_details"))]
        let span = tracing::trace_span!(
            "task execution completed",
            new_children = tracing::field::Empty
        )
        .entered();
        #[cfg(feature = "trace_task_details")]
        let span = tracing::trace_span!(
            "task execution completed",
            task_id = display(task_id),
            result = match result.as_ref() {
                Ok(value) => display(either::Either::Left(value)),
                Err(err) => display(either::Either::Right(err)),
            },
            new_children = tracing::field::Empty,
            immutable = tracing::field::Empty,
            new_output = tracing::field::Empty,
            output_dependents = tracing::field::Empty,
            aggregation_number = tracing::field::Empty,
            stale = tracing::field::Empty,
        )
        .entered();

        let is_error = result.is_err();

        let mut ctx = self.execute_context(turbo_tasks);

        // Normally only the provisional dependencies of accessed `LazyReadRef`s remain here:
        // dropping a `KeyedReadRef` or an unaccessed `LazyReadRef` within the execution already
        // refined or removed its dependency. Others only remain when a ref leaked (the manager
        // panics after this returns) or its refinement was refused because the cell content was
        // missing (e.g. during a concurrent `update_cell`). Their ids are only meaningful within
        // this execution, so convert them to normal dependencies first, before the outdated edges
        // are cleaned up, to keep the dependency graph consistent.
        if has_provisional_reads && self.should_track_dependencies() {
            self.convert_remaining_provisional_cell_dependencies_at_task_completion(
                &mut ctx, task_id,
            );
        }
        // Only checked for executions with `keyed_reader()` or `lazy_reader()` reads, so other
        // tasks don't pay for it.
        debug_assert!(
            !has_provisional_reads
                || !ctx
                    .task(task_id, TaskDataCategory::Data)
                    .iter_cell_dependencies_keyed()
                    .any(|(_, key)| key.is_provisional()),
            "`CellKeyKind::Provisional` dependencies must be converted when the execution \
             completes"
        );

        let TaskExecutionCompletePrepareResult {
            new_children,
            is_now_immutable,
            #[cfg(feature = "verify_determinism")]
            no_output_set,
            new_output,
            #[cfg(feature = "task_dirty_cause")]
            function_id,
            output_dependent_tasks,
            is_recomputation,
            is_session_dependent,
        } = match self.task_execution_completed_prepare(
            &mut ctx,
            #[cfg(feature = "trace_task_details")]
            &span,
            task_id,
            result,
            cell_counters,
            #[cfg(feature = "verify_determinism")]
            stateful,
            has_invalidator,
        ) {
            Ok(r) => r,
            Err(stale_priority) => {
                // Task was stale and has been rescheduled
                #[cfg(feature = "trace_task_details")]
                span.record("stale", "prepare");
                return Some(stale_priority);
            }
        };

        #[cfg(feature = "trace_task_details")]
        span.record("new_output", new_output.is_some());
        #[cfg(feature = "trace_task_details")]
        span.record("output_dependents", output_dependent_tasks.len());

        if !output_dependent_tasks.is_empty() {
            self.task_execution_completed_invalidate_output_dependent(
                &mut ctx,
                task_id,
                #[cfg(feature = "task_dirty_cause")]
                function_id,
                output_dependent_tasks,
            );
        }

        let has_new_children = !new_children.is_empty();
        span.record("new_children", new_children.len());

        if has_new_children
            && let Some(stale_priority) =
                self.task_execution_completed_connect(&mut ctx, task_id, new_children)
        {
            // Task was stale and has been rescheduled
            #[cfg(feature = "trace_task_details")]
            span.record("stale", "connect");
            return Some(stale_priority);
        }

        let (stale_priority, in_progress_cells, removed_data) = self
            .task_execution_completed_finish(
                &mut ctx,
                task_id,
                #[cfg(feature = "verify_determinism")]
                no_output_set,
                new_output,
                is_now_immutable,
                is_session_dependent,
                cell_counters,
                is_error,
                is_recomputation,
            );
        if let Some(stale_priority) = stale_priority {
            // Task was stale and has been rescheduled
            #[cfg(feature = "trace_task_details")]
            span.record("stale", "finish");
            return Some(stale_priority);
        }

        // Drop data outside of critical sections
        drop(removed_data);
        drop(in_progress_cells);

        None
    }

    fn task_execution_completed_prepare(
        &self,
        ctx: &mut ExecuteContext<'_>,
        #[cfg(feature = "trace_task_details")] span: &Span,
        task_id: TaskId,
        result: Result<RawVc, TurboTasksExecutionError>,
        cell_counters: &AutoMap<ValueTypeId, u32, BuildHasherDefault<FxHasher>, 8>,
        #[cfg(feature = "verify_determinism")] stateful: bool,
        has_invalidator: bool,
    ) -> Result<TaskExecutionCompletePrepareResult, TaskPriority> {
        let mut task = ctx.task(task_id, TaskDataCategory::All);
        let is_recomputation = task.is_dirty().is_none();
        // Without dependency tracking, the SessionDependent dirty state is never read (no session
        // restore), so skip the work
        let is_session_dependent = self.should_track_dependencies()
            && matches!(task.get_task_type(), TaskTypeRef::Cached(tt) if tt.native_fn().is_session_dependent);
        let Some(in_progress) = task.get_in_progress_mut() else {
            panic!("Task execution completed, but task is not in progress: {task:#?}");
        };
        if matches!(in_progress, InProgressState::Canceled) {
            return Ok(TaskExecutionCompletePrepareResult {
                new_children: Default::default(),
                is_now_immutable: false,
                #[cfg(feature = "verify_determinism")]
                no_output_set: false,
                #[cfg(feature = "task_dirty_cause")]
                function_id: None,
                new_output: None,
                output_dependent_tasks: Default::default(),
                is_recomputation,
                is_session_dependent,
            });
        }
        let &mut InProgressState::InProgress(InProgressStateInner {
            stale,
            ref mut new_children,
            once_task: is_once_task,
            ..
        }) = in_progress
        else {
            panic!("Task execution completed, but task is not in progress: {task:#?}");
        };

        // If the task is stale, reschedule it
        #[cfg(not(feature = "no_fast_stale"))]
        if stale && !is_once_task {
            let stale_priority = compute_stale_priority(&task);
            let Some(InProgressState::InProgress(InProgressStateInner {
                done_event,
                mut new_children,
                ..
            })) = task.take_in_progress()
            else {
                unreachable!();
            };
            let old = task.set_in_progress(InProgressState::Scheduled {
                done_event,
                reason: TaskExecutionReason::Stale,
            });
            debug_assert!(old.is_none(), "InProgress already exists");
            // Remove old children from new_children to leave only the children that had their
            // active count increased
            for task in task.iter_children() {
                new_children.remove(&task);
            }
            drop(task);

            // We need to undo the active count increase for the children since we throw away the
            // new_children list now.
            AggregationUpdateQueue::run(
                AggregationUpdateJob::DecreaseActiveCounts {
                    task_ids: new_children.into_iter().collect(),
                },
                ctx,
            );
            return Err(stale_priority);
        }

        // take the children from the task to process them
        let mut new_children = take(new_children);

        // get the function id for the dirty cause
        #[cfg(feature = "task_dirty_cause")]
        let function_id = match task.get_task_type() {
            TaskTypeRef::Cached(task_type) => Some(turbo_tasks::registry::get_function_id(
                task_type.native_fn(),
            )),
            TaskTypeRef::Transient(_) => None,
        };

        // handle stateful (only tracked when verify_determinism is enabled)
        #[cfg(feature = "verify_determinism")]
        if stateful {
            task.set_stateful(true);
        }

        // handle has_invalidator
        if has_invalidator {
            task.set_invalidator(true);
        }

        // handle cell counters: update max index and remove cells that are no longer used
        // On error, skip this update: the task may have failed before creating all cells it
        // normally creates, so cell_counters is incomplete. Clearing cell_type_max_index entries
        // based on partial counters would cause "cell no longer exists" errors for tasks that
        // still hold dependencies on those cells. The old cell data is preserved on error
        // (see task_execution_completed_cleanup), so keeping cell_type_max_index consistent with
        // that data is correct.
        // NOTE: This must stay in sync with task_execution_completed_cleanup, which similarly
        // skips cell data removal on error.
        if result.is_ok() || is_recomputation {
            let old_counters: FxHashMap<_, _> = task
                .iter_cell_type_max_index()
                .map(|(&k, &v)| (k, v))
                .collect();
            let mut counters_to_remove = old_counters.clone();

            for (&cell_type, &max_index) in cell_counters.iter() {
                if let Some(old_max_index) = counters_to_remove.remove(&cell_type) {
                    if old_max_index != max_index {
                        task.insert_cell_type_max_index(cell_type, max_index);
                    }
                } else {
                    task.insert_cell_type_max_index(cell_type, max_index);
                }
            }
            for (cell_type, _) in counters_to_remove {
                task.remove_cell_type_max_index(&cell_type);
            }
        }

        let mut queue = AggregationUpdateQueue::new();

        let mut old_edges = Vec::new();

        let has_children = !new_children.is_empty();
        let is_immutable = task.immutable();
        let task_dependencies_for_immutable =
            // Task was previously marked as immutable
            if !is_immutable
            // Task is not session dependent (session dependent tasks can change between sessions)
            && !is_session_dependent
            // Task has no invalidator
            && !task.invalidator()
            // Task has no dependencies on collectibles
            && task.is_collectibles_dependencies_empty()
        {
            Some(
                // Collect all dependencies on tasks to check if all dependencies are immutable.
                task.iter_output_dependencies()
                    .chain(task.iter_cell_dependencies().map(|r| r.task))
                    .chain(task.iter_cell_dependencies_keyed().map(|(r, _)| r.task))
                    .collect::<FxHashSet<_>>(),
            )
        } else {
            None
        };

        if has_children {
            // Prepare all new children
            let _aggregation_number =
                prepare_new_children(task_id, &mut task, &new_children, &mut queue);

            #[cfg(feature = "trace_task_details")]
            span.record("aggregation_number", _aggregation_number);

            // Filter actual new children
            old_edges.extend(
                task.iter_children()
                    .filter(|task| !new_children.remove(task))
                    .map(OutdatedEdge::Child),
            );
        } else {
            old_edges.extend(task.iter_children().map(OutdatedEdge::Child));
        }

        old_edges.extend(
            task.iter_outdated_collectibles()
                .map(|(&collectible, &count)| OutdatedEdge::Collectible(collectible, count)),
        );

        if self.should_track_dependencies() {
            // IMPORTANT: Use iter_outdated_* here, NOT iter_* (active dependencies).
            // At execution start, active deps are copied to outdated as a "before" snapshot.
            // During execution, new deps are added to active.
            // Here at completion, we clean up only the OUTDATED deps (the "before" snapshot).
            // Using iter_* (active) instead would incorrectly clean up deps that are still valid,
            // breaking dependency tracking.
            old_edges.extend(task.iter_outdated_cell_dependencies().map(|cell| {
                OutdatedEdge::CellDependency {
                    dependent: task_id,
                    cell,
                }
            }));
            old_edges.extend(
                task.iter_outdated_cell_dependencies_keyed()
                    .map(|(cell, key)| OutdatedEdge::KeyedCellDependency {
                        dependent: task_id,
                        cell,
                        key,
                    }),
            );
            old_edges.extend(task.iter_outdated_output_dependencies().map(|output_task| {
                OutdatedEdge::OutputDependency {
                    dependent: task_id,
                    output_task,
                }
            }));
            old_edges.extend(
                task.iter_outdated_collectibles_dependencies()
                    .map(OutdatedEdge::CollectiblesDependency),
            );
        }

        // Check if output need to be updated
        let current_output = task.get_output();
        #[cfg(feature = "verify_determinism")]
        let no_output_set = current_output.is_none();
        let new_output = match result.map(RawVc::unpack) {
            Ok(RawVcUnpacked::TaskOutput(output_task_id)) => {
                if let Some(OutputValue::Output(current_task_id)) = current_output
                    && *current_task_id == output_task_id
                {
                    None
                } else {
                    Some(OutputValue::Output(output_task_id))
                }
            }
            Ok(RawVcUnpacked::TaskCell(output_task_id, cell)) => {
                if let Some(OutputValue::Cell(CellRef {
                    task: current_task_id,
                    cell: current_cell,
                })) = current_output
                    && *current_task_id == output_task_id
                    && *current_cell == cell
                {
                    None
                } else {
                    Some(OutputValue::Cell(CellRef {
                        task: output_task_id,
                        cell,
                    }))
                }
            }
            Ok(RawVcUnpacked::LocalOutput(..)) => {
                panic!("Non-local tasks must not return a local Vc");
            }
            Err(err) => {
                if let Some(OutputValue::Error(old_error)) = current_output
                    && **old_error == err
                {
                    None
                } else {
                    Some(OutputValue::Error(Arc::new((&err).into())))
                }
            }
        };
        let mut output_dependent_tasks = SmallVec::<[_; 4]>::new();
        // When output has changed, grab the dependent tasks
        if new_output.is_some() && ctx.should_track_dependencies() {
            // Dependents whose reverse edge is still buffered need to be invalidated too.
            self.take_deferred_edges_into(&mut task);
            output_dependent_tasks = task.iter_output_dependent().collect();
        }

        drop(task);

        // Check if the task can be marked as immutable
        let mut is_now_immutable = false;
        if let Some(dependencies) = task_dependencies_for_immutable
            && dependencies
                .iter()
                .all(|&task_id| ctx.task(task_id, TaskDataCategory::Data).immutable())
        {
            is_now_immutable = true;
        }
        #[cfg(feature = "trace_task_details")]
        span.record("immutable", is_immutable || is_now_immutable);

        if !queue.is_empty() || !old_edges.is_empty() {
            #[cfg(any(
                feature = "trace_task_completion",
                feature = "trace_aggregation_update_stats"
            ))]
            let _span = tracing::trace_span!(
                "remove old edges and prepare new children",
                stats = tracing::field::Empty
            )
            .entered();
            // Remove outdated edges first, before removing in_progress+dirty flag.
            // We need to make sure all outdated edges are removed before the task can potentially
            // be scheduled and executed again
            #[cfg(feature = "trace_aggregation_update_stats")]
            {
                let stats = cleanup_old_edges(task_id, old_edges, queue, ctx);
                _span.record("stats", tracing::field::debug(stats));
            }
            #[cfg(not(feature = "trace_aggregation_update_stats"))]
            cleanup_old_edges(task_id, old_edges, queue, ctx);
        }

        Ok(TaskExecutionCompletePrepareResult {
            new_children,
            is_now_immutable,
            #[cfg(feature = "verify_determinism")]
            no_output_set,
            #[cfg(feature = "task_dirty_cause")]
            function_id,
            new_output,
            output_dependent_tasks,
            is_recomputation,
            is_session_dependent,
        })
    }

    fn task_execution_completed_invalidate_output_dependent(
        &self,
        ctx: &mut ExecuteContext<'_>,
        task_id: TaskId,
        #[cfg(feature = "task_dirty_cause")] function_id: Option<FunctionId>,
        output_dependent_tasks: SmallVec<[TaskId; 4]>,
    ) {
        debug_assert!(!output_dependent_tasks.is_empty());

        #[cfg(feature = "task_dirty_cause")]
        let cause = match function_id {
            Some(function) => TaskDirtyCause::OutputChange { function },
            None => TaskDirtyCause::RootOutputChange,
        };

        if output_dependent_tasks.len() > 1 {
            ctx.prepare_tasks(
                output_dependent_tasks
                    .iter()
                    .map(|&id| (id, TaskDataCategory::All)),
                "invalidate output dependents",
            );
        }

        fn process_output_dependents(
            ctx: &mut ExecuteContext<'_>,
            task_id: TaskId,
            #[cfg(feature = "task_dirty_cause")] cause: &TaskDirtyCause,
            dependent_task_id: TaskId,
            queue: &mut AggregationUpdateQueue,
            to_schedule: &mut TasksToSchedule,
        ) {
            #[cfg(feature = "trace_task_output_dependencies")]
            let span = tracing::trace_span!(
                "invalidate output dependency",
                task = %task_id,
                dependent_task = %dependent_task_id,
                result = tracing::field::Empty,
            )
            .entered();
            let mut make_stale = true;
            let mut dependent = ctx.task(dependent_task_id, TaskDataCategory::All);
            let transient_task_type = dependent.get_transient_task_type();
            if transient_task_type.is_some_and(|tt| matches!(&**tt, TransientTask::Once(_))) {
                // once tasks are never invalidated
                #[cfg(feature = "trace_task_output_dependencies")]
                span.record("result", "once task");
                return;
            }
            if dependent.outdated_output_dependencies_contains(&task_id) {
                #[cfg(feature = "trace_task_output_dependencies")]
                span.record("result", "outdated dependency");
                // output dependency is outdated, so it hasn't read the output yet
                // and doesn't need to be invalidated
                // But importantly we still need to make the task dirty as it should no longer
                // be considered as "recomputation".
                make_stale = false;
            } else if !dependent.output_dependencies_contains(&task_id) {
                // output dependency has been removed, so the task doesn't depend on the
                // output anymore and doesn't need to be invalidated
                #[cfg(feature = "trace_task_output_dependencies")]
                span.record("result", "no backward dependency");
                return;
            }
            // The dependent is handed to the scheduler only after its dirty state has been
            // propagated to the aggregating uppers (see `invalidate_without_scheduling`).
            if let Some(parent_priority) = make_task_dirty_without_scheduling(
                &mut dependent,
                make_stale,
                #[cfg(feature = "task_dirty_cause")]
                cause.clone(),
                queue,
                ctx,
            ) {
                to_schedule.push((
                    dependent_task_id,
                    ctx.schedule_task_priority(&dependent, parent_priority),
                ));
            }
            #[cfg(feature = "trace_task_output_dependencies")]
            span.record("result", "marked dirty");
        }

        // Like `invalidate_tasks`: the dependents of all chunks are handed to the scheduler
        // together after every chunk has propagated its dirty state. This does not suppress
        // pre-existing work, or a read that executes an already scheduled task itself.
        if output_dependent_tasks.len() > DEPENDENT_TASKS_DIRTY_PARALLELIZATION_THRESHOLD {
            let child_ctx = ctx.child_context();
            #[cfg(feature = "task_dirty_cause")]
            let cause = &cause;
            let chunks: Vec<TasksToSchedule> =
                parallel::map_collect_chunked(&output_dependent_tasks, |chunk| {
                    let mut ctx = child_ctx.create();
                    let mut queue = AggregationUpdateQueue::new();
                    let mut to_schedule = TasksToSchedule::with_capacity(chunk.len());
                    for &dependent_task_id in chunk {
                        process_output_dependents(
                            &mut ctx,
                            task_id,
                            #[cfg(feature = "task_dirty_cause")]
                            cause,
                            dependent_task_id,
                            &mut queue,
                            &mut to_schedule,
                        )
                    }
                    to_schedule.extend(queue.execute_without_scheduling(&mut ctx));
                    to_schedule
                });
            let to_schedule = flatten_tasks_to_schedule(chunks);
            if !to_schedule.is_empty() {
                ctx.schedule_tasks(&to_schedule);
            }
        } else {
            let mut queue = AggregationUpdateQueue::new();
            let mut to_schedule = TasksToSchedule::with_capacity(output_dependent_tasks.len());
            for dependent_task_id in output_dependent_tasks {
                process_output_dependents(
                    ctx,
                    task_id,
                    #[cfg(feature = "task_dirty_cause")]
                    &cause,
                    dependent_task_id,
                    &mut queue,
                    &mut to_schedule,
                );
            }
            to_schedule.extend(queue.execute_without_scheduling(ctx));
            if !to_schedule.is_empty() {
                ctx.schedule_tasks(&to_schedule);
            }
        }
    }

    fn task_execution_completed_connect(
        &self,
        ctx: &mut ExecuteContext<'_>,
        task_id: TaskId,
        new_children: FxHashSet<TaskId>,
    ) -> Option<TaskPriority> {
        debug_assert!(!new_children.is_empty());

        let mut task = ctx.task(task_id, TaskDataCategory::All);
        let Some(in_progress) = task.get_in_progress() else {
            panic!("Task execution completed, but task is not in progress: {task:#?}");
        };
        if matches!(in_progress, InProgressState::Canceled) {
            // Task was canceled in the meantime, so we don't connect the children
            return None;
        }
        let InProgressState::InProgress(InProgressStateInner {
            #[cfg(not(feature = "no_fast_stale"))]
            stale,
            once_task: is_once_task,
            ..
        }) = in_progress
        else {
            panic!("Task execution completed, but task is not in progress: {task:#?}");
        };

        // If the task is stale, reschedule it
        #[cfg(not(feature = "no_fast_stale"))]
        if *stale && !is_once_task {
            let stale_priority = compute_stale_priority(&task);
            let Some(InProgressState::InProgress(InProgressStateInner { done_event, .. })) =
                task.take_in_progress()
            else {
                unreachable!();
            };
            let old = task.set_in_progress(InProgressState::Scheduled {
                done_event,
                reason: TaskExecutionReason::Stale,
            });
            debug_assert!(old.is_none(), "InProgress already exists");
            drop(task);

            // All `new_children` are currently hold active with an active count and we need to undo
            // that. (We already filtered out the old children from that list)
            AggregationUpdateQueue::run(
                AggregationUpdateJob::DecreaseActiveCounts {
                    task_ids: new_children.into_iter().collect(),
                },
                ctx,
            );
            return Some(stale_priority);
        }

        let has_active_count = ctx.should_track_activeness() && task.has_positive_active_count();
        connect_children(
            ctx,
            task_id,
            task,
            new_children,
            has_active_count,
            ctx.should_track_activeness(),
        );

        None
    }

    #[allow(clippy::type_complexity)]
    fn task_execution_completed_finish(
        &self,
        ctx: &mut ExecuteContext<'_>,
        task_id: TaskId,
        #[cfg(feature = "verify_determinism")] no_output_set: bool,
        new_output: Option<OutputValue>,
        is_now_immutable: bool,
        is_session_dependent: bool,
        cell_counters: &AutoMap<ValueTypeId, u32, BuildHasherDefault<FxHasher>, 8>,
        is_error: bool,
        is_recomputation: bool,
    ) -> (
        Option<TaskPriority>,
        Option<
            auto_hash_map::AutoMap<CellId, InProgressCellState, BuildHasherDefault<FxHasher>, 1>,
        >,
        Vec<SharedReference>,
    ) {
        let mut task = ctx.task(task_id, TaskDataCategory::All);
        let Some(in_progress) = task.take_in_progress() else {
            panic!("Task execution completed, but task is not in progress: {task:#?}");
        };
        if matches!(in_progress, InProgressState::Canceled) {
            // Task was canceled in the meantime, so we don't finish it
            let removed_data = Self::task_execution_completed_cleanup(
                &mut task,
                cell_counters,
                is_error,
                is_recomputation,
            );
            return (None, None, removed_data);
        }
        let InProgressState::InProgress(InProgressStateInner {
            done_event,
            once_task: is_once_task,
            stale,
            marked_as_completed: _,
            new_children,
        }) = in_progress
        else {
            panic!("Task execution completed, but task is not in progress: {task:#?}");
        };
        debug_assert!(new_children.is_empty());

        // If the task is stale, reschedule it
        if stale && !is_once_task {
            let stale_priority = compute_stale_priority(&task);
            let old = task.set_in_progress(InProgressState::Scheduled {
                done_event,
                reason: TaskExecutionReason::Stale,
            });
            debug_assert!(old.is_none(), "InProgress already exists");
            return (Some(stale_priority), None, Vec::new());
        }

        // Set the output if it has changed
        let mut old_content = None;
        if let Some(value) = new_output {
            old_content = task.set_output(value);
        }

        // If the task has no invalidator and has no mutable dependencies, it does not have a way
        // to be invalidated and we can mark it as immutable.
        if is_now_immutable {
            task.set_immutable(true);
        }

        // Notify in progress cells and remove all of them
        let in_progress_cells = task.take_in_progress_cells();
        if let Some(ref cells) = in_progress_cells {
            for state in cells.values() {
                state.event.notify(usize::MAX);
            }
        }

        // Compute and apply the new dirty state, propagating to aggregating ancestors
        let new_dirtyness = if is_session_dependent {
            Some(Dirtyness::SessionDependent)
        } else {
            None
        };
        #[cfg(feature = "verify_determinism")]
        let dirty_changed = task.get_dirty().cloned() != new_dirtyness;
        let data_update = task.update_dirty_state(new_dirtyness);

        // Under verify_determinism we re-run a task whose dirty state or output unexpectedly
        // changed during execution to confirm determinism. The leaf priority keeps these
        // verification reruns at the highest priority.
        #[cfg(feature = "verify_determinism")]
        let stale_priority: Option<TaskPriority> =
            ((dirty_changed || no_output_set) && !task_id.is_transient() && !is_once_task)
                .then(TaskPriority::leaf);
        #[cfg(not(feature = "verify_determinism"))]
        let stale_priority: Option<TaskPriority> = None;
        let removed_data = if stale_priority.is_some() {
            let old = task.set_in_progress(InProgressState::Scheduled {
                done_event,
                reason: TaskExecutionReason::Stale,
            });
            debug_assert!(old.is_none(), "InProgress already exists");
            drop(task);
            Vec::new()
        } else {
            // Clean up before the completion becomes visible: once the guard is dropped, the next
            // execution can start, and cleaning up after that would remove its state.
            let removed_data = Self::task_execution_completed_cleanup(
                &mut task,
                cell_counters,
                is_error,
                is_recomputation,
            );
            drop(task);

            // Notify dependent tasks that are waiting for this task to finish
            done_event.notify(usize::MAX);
            removed_data
        };

        drop(old_content);

        if let Some(data_update) = data_update {
            AggregationUpdateQueue::run(data_update, ctx);
        }

        // We return so the data can be dropped outside of critical sections
        (stale_priority, in_progress_cells, removed_data)
    }

    /// Removes the cells this execution no longer has and frees the per-execution bookkeeping
    /// (`cleanup_after_execution`).
    ///
    /// Runs under the same task guard that completes the execution, before the completion is
    /// published (`in_progress` removed and `done_event` notified). Otherwise a waiter could start
    /// the next execution in between, and this cleanup would remove that execution's state, e.g.
    /// the outdated dependencies it was just given.
    ///
    /// Returns the removed cell data, so it can be dropped outside of the critical section.
    fn task_execution_completed_cleanup(
        task: &mut TaskGuard<'_>,
        cell_counters: &AutoMap<ValueTypeId, u32, BuildHasherDefault<FxHasher>, 8>,
        is_error: bool,
        is_recomputation: bool,
    ) -> Vec<SharedReference> {
        let mut removed_cell_data = Vec::new();
        // An error is potentially caused by a eventual consistency, so we avoid updating cells
        // after an error as it is likely transient and we want to keep the dependent tasks
        // clean to avoid re-executions.
        // NOTE: This must stay in sync with task_execution_completed_prepare, which similarly
        // skips cell_type_max_index updates on error.
        if !is_error || is_recomputation {
            // Remove no longer existing cells and
            // find all outdated data items (removed cells, outdated edges)
            // Note: We do not mark the tasks as dirty here, as these tasks are unused or stale
            // anyway and we want to avoid needless re-executions. When the cells become
            // used again, they are invalidated from the update cell operation.
            let to_remove: Vec<_> = task
                .iter_cell_data()
                .filter_map(|(cell, _)| {
                    cell_counters
                        .get(&cell.type_id())
                        .is_none_or(|start_index| cell.index() >= *start_index)
                        .then_some(*cell)
                })
                .collect();
            removed_cell_data.reserve_exact(to_remove.len());
            for cell in to_remove {
                if let Some(data) =
                    task.remove_cell_data(&cell, &get_value_type(cell.type_id()).persistence)
                {
                    removed_cell_data.push(data);
                }
            }
            // Remove cell_data_hash entries for cells that no longer exist
            let to_remove_hash: Vec<_> = task
                .iter_cell_data_hash()
                .filter_map(|(cell, _)| {
                    cell_counters
                        .get(&cell.type_id())
                        .is_none_or(|start_index| cell.index() >= *start_index)
                        .then_some(*cell)
                })
                .collect();
            for cell in to_remove_hash {
                task.remove_cell_data_hash(&cell);
            }
        }

        // Free memory now that execution is complete.
        task.cleanup_after_execution();

        // Return so we can drop outside of critical sections
        removed_cell_data
    }

    /// Warns through the compilation event queue (so Next.js logs it) that a snapshot is still
    /// waiting for active operations to finish.
    fn report_slow_settle_for_snapshot(
        turbo_tasks: &TurboTasks<TurboTasksBackend>,
        slow: SlowSettle,
    ) {
        let SlowSettle {
            waited,
            active_at_start,
            active_now,
        } = slow;
        turbo_tasks.send_compilation_event(Arc::new(DiagnosticEvent::new(
            Severity::Warning,
            format!(
                "Writing to the filesystem cache has been waiting {}s for active operations to \
                 finish ({active_at_start} active when it started, {active_now} active now)",
                waited.as_secs(),
            ),
        )));
    }

    /// Prints the standard message emitted when the background persisting process stops due to an
    /// unrecoverable write error. The caller is responsible for returning from the background job.
    fn log_unrecoverable_persist_error() {
        eprintln!(
            "Persisting is disabled for this session due to an unrecoverable error. Stopping the \
             background persisting process."
        );
    }

    fn run_backend_job<'a>(
        &'a self,
        job: TurboTasksBackendJob,
        turbo_tasks: &'a TurboTasks<TurboTasksBackend>,
    ) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        Box::pin(async move {
            match job {
                TurboTasksBackendJob::Snapshot => {
                    debug_assert!(self.should_persist());

                    /// Configurable idle timeout for snapshot persistence.
                    /// Defaults to 2 seconds if not set or if the value is invalid.
                    static IDLE_TIMEOUT: LazyLock<Duration> = LazyLock::new(|| {
                        std::env::var("TURBO_ENGINE_SNAPSHOT_IDLE_TIMEOUT_MILLIS")
                            .ok()
                            .and_then(|v| v.parse::<u64>().ok())
                            .map(Duration::from_millis)
                            .unwrap_or(Duration::from_secs(2))
                    });

                    /// Minimum accumulated compilation (non-idle) time since the last persisted
                    /// snapshot before a periodic snapshot is worth its fixed
                    /// overhead/ Persistence exists to save work on the next run, and
                    /// accumulated compilation time is a good proxy for how
                    /// much work a snapshot would save. Snapshots triggered by
                    /// shutdown or tests bypass this.
                    /// Defaults to 1s
                    static MIN_SNAPSHOT_ACTIVE_TIME: LazyLock<Duration> = LazyLock::new(|| {
                        std::env::var("TURBO_ENGINE_SNAPSHOT_MIN_ACTIVE_TIME_MILLIS")
                            .ok()
                            .and_then(|v| v.parse::<u64>().ok())
                            .map(Duration::from_millis)
                            .unwrap_or(Duration::from_secs(1))
                    });

                    let mut last_snapshot = self.start_time;
                    let mut activity = self.activity.subscribe();
                    // Which idle periods get an idle deadline in the next cycle. `None`: any idle
                    // period, but not before a full timeout from the cycle start. `Some(cutoff)`:
                    // only an idle period that began after `cutoff`; set when a cycle persisted
                    // nothing, so we don't snapshot the same idle period again.
                    let mut next_idle_cutoff: Option<Instant> = None;
                    let mut is_first = true;
                    // Owns the eviction policy (mode + threshold state); decides each
                    // cycle whether an eviction sweep is worthwhile.
                    let mut eviction_control = EvictionControl::new(self.options.eviction_mode);
                    'outer: loop {
                        const FIRST_SNAPSHOT_WAIT: Duration = Duration::from_secs(300);
                        const SNAPSHOT_INTERVAL: Duration = Duration::from_secs(120);
                        let (time, mut reason) = if is_first {
                            (FIRST_SNAPSHOT_WAIT, SnapshotReason::InitialSnapshotTimeout)
                        } else {
                            (SNAPSHOT_INTERVAL, SnapshotReason::RegularSnapshotInterval)
                        };

                        if activity.status() == BackendActivity::Stopping {
                            return;
                        }
                        let strategy = match next_idle_cutoff {
                            None => IdleDeadlineStrategy::Fresh {
                                not_before: Instant::now(),
                            },
                            Some(cutoff) => IdleDeadlineStrategy::After { cutoff },
                        };

                        let until = last_snapshot + time;
                        if until > Instant::now() {
                            loop {
                                let current = activity.status();
                                if current == BackendActivity::Stopping {
                                    return;
                                }
                                let idle_deadline = current
                                    .idle_deadline(strategy, *IDLE_TIMEOUT)
                                    .unwrap_or_else(far_future);
                                tokio::select! {
                                    changed = activity.changed() => {
                                        // Only fails once the sender (owned by the backend) is
                                        // gone, i.e. the backend is being dropped.
                                        if changed.is_err() {
                                            return;
                                        }
                                    },
                                    _ = tokio::time::sleep_until(until) => {
                                        break;
                                    },
                                    _ = tokio::time::sleep_until(idle_deadline) => {
                                        // Decide on the latest value: the idle period may have
                                        // changed since the deadline was computed. Otherwise, the
                                        // next iteration recomputes the deadline.
                                        if activity
                                            .status()
                                            .should_snapshot(strategy, *IDLE_TIMEOUT)
                                        {
                                            reason = SnapshotReason::IdleTimeout;
                                            break;
                                        }
                                    },
                                }
                            }
                        }

                        // Persistence exists to save work; accumulated compilation time is
                        // the proxy for how much work a snapshot would save. Skip periodic
                        // snapshots below the threshold. Shutdown (Stop) and tests must always
                        // flush, but they don't run through this loop (Stop is handled in
                        // stop(), Test in snapshot_and_evict_for_testing), so every reason
                        // reaching here is subject to the threshold.
                        if self.activity.active_time() < *MIN_SNAPSHOT_ACTIVE_TIME {
                            // Not enough compilation time accumulated — skip the (potentially
                            // expensive) snapshot. Advance scheduling state as if we had run,
                            // but keep the active time so it carries toward the next cycle.
                            // Only an idle period that begins after this decision gets an idle
                            // deadline (as after a no-data snapshot), so we don't restart the
                            // short idle timeout every cycle and spin while idle.
                            next_idle_cutoff = Some(Instant::now());
                            is_first = false;
                            last_snapshot = Instant::now();
                            continue 'outer;
                        }

                        // Create a root span shared by both the snapshot/persist
                        // work and the subsequent compaction so they appear
                        // grouped together in trace viewers.
                        let background_span =
                            tracing::info_span!(parent: None, "background snapshot");
                        // Taken before the attempt: an idle period that begins while it runs
                        // still gets an idle deadline after a no-data snapshot. (The time
                        // `snapshot_and_persist` returns is usually taken later, after GC.)
                        let attempt_start = Instant::now();
                        match self.snapshot_and_persist(background_span.id(), reason, turbo_tasks) {
                            Err(err) => {
                                // save_snapshot consumed persisted_task_cache_log entries;
                                // further snapshots would corrupt the task graph.
                                eprintln!("Persisting failed: {err:?}");
                                Self::log_unrecoverable_persist_error();
                                return;
                            }
                            Ok(None) => {
                                // An idle snapshot found operations in flight. Nothing was
                                // persisted, so keep the accumulated active time and scheduling
                                // state. Use a fresh idle deadline, so we retry after a full
                                // timeout if we are still idle; otherwise the next idle period
                                // or interval picks it up.
                                next_idle_cutoff = None;
                                continue 'outer;
                            }
                            Ok(Some((snapshot_start, new_data, _gc_outcome))) => {
                                // With new data, the next idle period is 'fresh'. Without, only
                                // an idle period that began after this attempt started gets an
                                // idle deadline (including one from during the attempt).
                                next_idle_cutoff = (!new_data).then_some(attempt_start);
                                is_first = false;
                                last_snapshot = snapshot_start;
                                // A completed snapshot attempt means the accumulated
                                // compilation time has been accounted for: either it produced
                                // work we just persisted (new_data), or it produced nothing to
                                // persist — in which case that time amounted to no savable
                                // state. Either way, reset so stale time doesn't carry into the
                                // next cycle. If still timing an active period, reset() keeps it
                                // running from now so time before this snapshot isn't counted.
                                self.activity.reset_active_time();

                                // Whether turbo-tasks has stopped being idle (busy or
                                // stopping), from the latest published activity. Doesn't
                                // block, and busy periods that already ended don't count.
                                macro_rules! check_idle_ended {
                                    () => {{ !self.activity.status().is_idle() }};
                                }
                                // Evict persisted tasks from memory to reclaim space.
                                // Like compaction, this runs after snapshot_and_persist
                                // as a separate concern.
                                //
                                // TODO: improve the eviction policy further. Better
                                // strategies to consider:
                                //   - Recency data: track last-access time per task and evict
                                //     least-recently-used entries first rather than all at once.
                                //   - Eviction intensity: partial sweeps (evict a fraction of
                                //     eligible tasks per cycle) to reduce latency spikes.
                                // `eviction_control` owns the mode + threshold decision. On a
                                // skipped cycle its baseline and `ran_eviction` stay untouched
                                // so growth accumulates toward the next cycle.
                                let ran_eviction = if eviction_control.should_evict(new_data) {
                                    // NOTE: we do not check for idle here, eviction is fast and
                                    // when enabled we should expect it to reclaim substantial
                                    // memory so racing with execution is as likely to save time as
                                    // cost it.
                                    self.storage.evict_after_snapshot(background_span.id());
                                    true
                                } else {
                                    false
                                };

                                // Compact while idle (up to limit), regardless of
                                // whether the snapshot had new data.
                                // `background_span` is not entered here because
                                // `EnteredSpan` is `!Send` and would prevent the
                                // future from being sent across threads when it
                                // suspends at the `select!` await below.
                                let mut ran_compaction = false;
                                const MAX_IDLE_COMPACTION_PASSES: usize = 10;
                                for _ in 0..MAX_IDLE_COMPACTION_PASSES {
                                    if check_idle_ended!() {
                                        continue 'outer;
                                    }
                                    // Enter the span only around the synchronous
                                    // compact() call so we never hold an
                                    // `EnteredSpan` across an await point.
                                    let compact_span = tracing::info_span!(
                                        parent: background_span.id(),
                                        "compact database",
                                        stats = tracing::field::Empty,
                                    )
                                    .entered();
                                    match self.backing_storage.compact() {
                                        Ok(Some(stats)) => {
                                            compact_span.record("stats", display(stats));
                                            ran_compaction = true;
                                        }
                                        Ok(None) => break,
                                        Err(err) => {
                                            eprintln!("Compaction failed: {err:?}");
                                            if self.backing_storage.has_unrecoverable_write_error()
                                            {
                                                Self::log_unrecoverable_persist_error();
                                                return;
                                            }
                                            break;
                                        }
                                    }
                                }
                                // After running snapshotting/eviction/compaction we have churned a
                                // _lot_ of memory if we are still
                                // idle tell `mimalloc` that now would be a good time to release
                                // memory back to the OS
                                if !check_idle_ended!()
                                    && (new_data || ran_compaction || ran_eviction)
                                {
                                    TurboMalloc::collect(true);
                                }

                                // Sample the new baseline after the collect above, which is what
                                // makes the evicted memory show up in `memory_usage`.
                                if ran_eviction {
                                    eviction_control.record_eviction();
                                }
                            }
                        }
                    }
                }
            }
        })
    }

    fn try_read_own_task_cell(
        &self,
        task_id: TaskId,
        cell: CellId,
        turbo_tasks: &TurboTasks<TurboTasksBackend>,
    ) -> Result<TypedCellContent> {
        let mut ctx = self.execute_context(turbo_tasks);
        let task = ctx.task(task_id, TaskDataCategory::Data);
        if let Some(content) = task.get_cell_data(&cell).cloned() {
            Ok(CellContent(Some(content)).into_typed(cell.type_id()))
        } else {
            Ok(CellContent(None).into_typed(cell.type_id()))
        }
    }

    fn read_task_collectibles(
        &self,
        task_id: TaskId,
        collectible_type: TraitTypeId,
        reader_id: Option<TaskId>,
        turbo_tasks: &TurboTasks<TurboTasksBackend>,
    ) -> AutoMap<RawVc, i32, BuildHasherDefault<FxHasher>, 1> {
        let mut ctx = self.execute_context(turbo_tasks);
        let mut collectibles = AutoMap::default();
        // Lock the reader together with the task, so that reading the collectibles and making the
        // reader's dependency on them current happen atomically. Otherwise a collectibles change in
        // between would still see the dependency as outdated (not read yet) and make the reader
        // dirty, but not stale. The reader's execution would then complete with the collectibles
        // it read before the change, and its dirty flag would be cleared.
        let (mut task, mut reader) = match reader_id {
            Some(reader_id) if reader_id != task_id => {
                let (task, reader) = ctx.task_pair(task_id, reader_id, TaskDataCategory::All);
                (task, Some(reader))
            }
            _ => (ctx.task(task_id, TaskDataCategory::All), None),
        };
        if task
            .get_persistent_task_type()
            .is_some_and(|t| !t.native_fn().is_root)
        {
            drop(task);
            drop(reader);
            panic!(
                "Reading collectibles of non-root task {} (reader: {}). The `root` attribute is \
                 missing on the task.",
                self.debug_get_task_description(task_id),
                reader_id.map_or_else(
                    || "unknown".to_string(),
                    |r| self.debug_get_task_description(r)
                )
            );
        }
        for (collectible, count) in task.iter_aggregated_collectibles() {
            if *count > 0 && collectible.collectible_type == collectible_type {
                *collectibles
                    .entry(RawVc::task_cell(
                        collectible.cell.task,
                        collectible.cell.cell,
                    ))
                    .or_insert(0) += 1;
            }
        }
        for (&collectible, &count) in task.iter_collectibles() {
            if collectible.collectible_type == collectible_type {
                *collectibles
                    .entry(RawVc::task_cell(
                        collectible.cell.task,
                        collectible.cell.cell,
                    ))
                    .or_insert(0) += count;
            }
        }
        if let Some(reader_id) = reader_id {
            let target = CollectiblesRef {
                task: task_id,
                collectible_type,
            };
            // A task reading its own collectibles uses the same guard for both roles.
            let reader = reader.as_mut().unwrap_or(&mut task);
            // The reader's forward edge tells whether the reverse edge exists: an edge from the
            // reader's previous execution (outdated) or an earlier read in this execution already
            // has one, so only a new edge adds it. Both tasks are locked, so this is atomic.
            let is_new_edge = !reader.remove_outdated_collectibles_dependencies(&target)
                && reader.add_collectibles_dependencies(target);
            if is_new_edge {
                task.push_collectibles_dependents((collectible_type, reader_id));
            }
        }
        collectibles
    }

    fn emit_collectible(
        &self,
        collectible_type: TraitTypeId,
        collectible: RawVc,
        task_id: TaskId,
        turbo_tasks: &TurboTasks<TurboTasksBackend>,
    ) {
        self.assert_valid_collectible(task_id, collectible);

        let Some((collectible_task, cell)) = collectible.as_task_cell() else {
            panic!("Collectibles need to be resolved");
        };
        let cell = CellRef {
            task: collectible_task,
            cell,
        };
        operation::UpdateCollectibleOperation::run(
            task_id,
            CollectibleRef {
                collectible_type,
                cell,
            },
            1,
            self.execute_context(turbo_tasks),
        );
    }

    fn unemit_collectible(
        &self,
        collectible_type: TraitTypeId,
        collectible: RawVc,
        count: u32,
        task_id: TaskId,
        turbo_tasks: &TurboTasks<TurboTasksBackend>,
    ) {
        self.assert_valid_collectible(task_id, collectible);

        let Some((collectible_task, cell)) = collectible.as_task_cell() else {
            panic!("Collectibles need to be resolved");
        };
        let cell = CellRef {
            task: collectible_task,
            cell,
        };
        operation::UpdateCollectibleOperation::run(
            task_id,
            CollectibleRef {
                collectible_type,
                cell,
            },
            -(i32::try_from(count).unwrap()),
            self.execute_context(turbo_tasks),
        );
    }

    fn unemit_collectibles(
        &self,
        collectible_type: TraitTypeId,
        collectibles: &TaskCollectiblesMap,
        task_id: TaskId,
        turbo_tasks: &TurboTasks<TurboTasksBackend>,
    ) {
        let updates: SmallVec<[_; 1]> = collectibles
            .iter()
            .filter(|&(_, &count)| count > 0)
            .map(|(&collectible, &count)| {
                self.assert_valid_collectible(task_id, collectible);
                let Some((collectible_task, cell)) = collectible.as_task_cell() else {
                    panic!("Collectibles need to be resolved");
                };
                (
                    CollectibleRef {
                        collectible_type,
                        cell: CellRef {
                            task: collectible_task,
                            cell,
                        },
                    },
                    -count,
                )
            })
            .collect();
        operation::UpdateCollectibleOperation::run_batch(
            task_id,
            updates,
            self.execute_context(turbo_tasks),
        );
    }

    fn update_task_cell(
        &self,
        task_id: TaskId,
        cell: CellId,
        content: CellContent,
        updated_key_hashes: Option<SmallVec<[u32; 2]>>,
        content_hash: Option<CellHash>,
        verification_mode: VerificationMode,
        turbo_tasks: &TurboTasks<TurboTasksBackend>,
    ) {
        update_cell(
            task_id,
            cell,
            content,
            updated_key_hashes,
            content_hash,
            verification_mode,
            self.execute_context(turbo_tasks),
        );
    }

    fn mark_own_task_as_finished(&self, task: TaskId, turbo_tasks: &TurboTasks<TurboTasksBackend>) {
        let mut ctx = self.execute_context(turbo_tasks);
        let mut task = ctx.task(task, TaskDataCategory::Data);
        if let Some(InProgressState::InProgress(InProgressStateInner {
            marked_as_completed,
            ..
        })) = task.get_in_progress_mut()
        {
            *marked_as_completed = true;
            // TODO this should remove the dirty state (also check session_dependent)
            // but this would break some assumptions for strongly consistent reads.
            // Client tasks are not connected yet, so we wouldn't wait for them.
            // Maybe that's ok in cases where mark_finished() is used? Seems like it?
        }
    }

    fn connect_task(
        &self,
        task: TaskId,
        parent_task: Option<TaskId>,
        turbo_tasks: &TurboTasks<TurboTasksBackend>,
    ) {
        self.assert_not_persistent_calling_transient(parent_task, task);
        let mut ctx = self.execute_context(turbo_tasks);
        // An `OperationVc` held without a pin can name a collected task (soft-deleted or already
        // gone). That is a bug in whoever held it, so fail loudly here, in the connecting task,
        // rather than letting the dead id spread into this task's output or another task's
        // arguments. Panic before `connect_child`, which would materialize and schedule an entry
        // for the missing task.
        if ctx.try_task(task, TaskDataCategory::Meta).is_none() {
            panic!(
                "connect_task: task {task} no longer exists (it was garbage collected). An \
                 `OperationVc` to it was held without a pin; hold it in a `GcRoot` or connect it \
                 from its parent task."
            );
        }
        connect_child(
            parent_task,
            task,
            /* release_construction_ref */ false,
            ctx,
        );
    }

    fn create_transient_task(&self, task_type: TransientTaskType) -> TaskId {
        let task_id = self.transient_task_id_factory.get();
        {
            let mut task = self.storage.access_mut(task_id);
            task.init_transient_task(task_id, task_type, self.should_track_activeness());
        }
        #[cfg(feature = "verify_aggregation_graph")]
        self.root_tasks.lock().insert(task_id);
        task_id
    }

    fn dispose_root_task(&self, task_id: TaskId, turbo_tasks: &TurboTasks<TurboTasksBackend>) {
        // Once stopping, it is too late to tear down tasks safely. Holding the context returned
        // here also blocks `stop()` from tearing storage down while this runs -- this is called
        // from JS (`root_task_dispose`, or `SubscriptionTask::drop`) on a thread that
        // `stop_and_wait` does not drain.
        let Some(mut ctx) = self.try_execute_context(turbo_tasks) else {
            return;
        };

        #[cfg(feature = "verify_aggregation_graph")]
        self.root_tasks.lock().remove(&task_id);

        let mut task = ctx.task(task_id, TaskDataCategory::All);
        let is_dirty = task.is_dirty();
        let has_dirty_containers = task.has_dirty_containers();
        if is_dirty.is_some() || has_dirty_containers {
            if let Some(activeness_state) = task.get_activeness_state_mut() {
                // We will finish the task, but it would be removed after the task is done
                activeness_state.unset_root_type();
                activeness_state.set_active_until_clean();
            };
        } else {
            if let Some(activeness_state) = task.take_all_activeness() {
                // Technically nobody should be listening to this event, but just in case
                // we notify it anyway
                activeness_state.all_clean_event.notify(usize::MAX);
            }
            // Remove all the outgoing edges of this task.
            let old_edges = capture_all_edges(&task);
            drop(task);

            if !old_edges.is_empty() {
                cleanup_old_edges(task_id, old_edges, AggregationUpdateQueue::new(), &mut ctx);
            }
        }
    }

    /// Verifies the aggregation edges of all resident tasks (see
    /// [`operation::verify_aggregation_edges`]). Must only be called when no aggregation updates
    /// run.
    #[cfg(any(test, feature = "verify_aggregation_graph"))]
    pub(crate) fn verify_aggregation_edges(&self) {
        if std::env::var("TURBO_ENGINE_VERIFY_GRAPH").ok().as_deref() == Some("0") {
            return;
        }
        let violations =
            operation::verify_aggregation_edges(&self.storage.aggregation_edges_for_verification());
        if !violations.is_empty() {
            panic!(
                "The aggregation edges are inconsistent ({} violations):\n{}",
                violations.len(),
                violations
                    .iter()
                    .take(20)
                    .map(String::as_str)
                    .collect::<Vec<_>>()
                    .join("\n")
            );
        }
    }

    #[cfg(feature = "verify_aggregation_graph")]
    fn verify_aggregation_graph(&self, turbo_tasks: &TurboTasks<TurboTasksBackend>, idle: bool) {
        if env::var("TURBO_ENGINE_VERIFY_GRAPH").ok().as_deref() == Some("0") {
            return;
        }
        use std::{collections::VecDeque, env, io::stdout};

        use crate::backend::operation::{get_uppers, is_aggregating_node};

        let mut ctx = self.execute_context(turbo_tasks);
        let root_tasks = self.root_tasks.lock().clone();

        for task_id in root_tasks.into_iter() {
            let mut queue = VecDeque::new();
            let mut visited = FxHashSet::default();
            let mut aggregated_nodes = FxHashSet::default();
            let mut collectibles = FxHashMap::default();
            let root_task_id = task_id;
            visited.insert(task_id);
            aggregated_nodes.insert(task_id);
            queue.push_back(task_id);
            let mut counter = 0;
            while let Some(task_id) = queue.pop_front() {
                counter += 1;
                if counter % 100000 == 0 {
                    println!(
                        "queue={}, visited={}, aggregated_nodes={}",
                        queue.len(),
                        visited.len(),
                        aggregated_nodes.len()
                    );
                }
                let task = ctx.task(task_id, TaskDataCategory::All);
                if idle && !self.activity.status().is_idle() {
                    return;
                }

                let uppers = get_uppers(&task);
                if task_id != root_task_id
                    && !uppers.iter().any(|upper| aggregated_nodes.contains(upper))
                {
                    panic!(
                        "Task {} {} doesn't report to any root but is reachable from one (uppers: \
                         {:?})",
                        task_id,
                        task.get_task_description(),
                        uppers
                    );
                }

                for (collectible, _) in task.iter_aggregated_collectibles() {
                    collectibles
                        .entry(*collectible)
                        .or_insert_with(|| (false, Vec::new()))
                        .1
                        .push(task_id);
                }

                for (&collectible, &value) in task.iter_collectibles() {
                    if value > 0 {
                        if let Some((flag, _)) = collectibles.get_mut(&collectible) {
                            *flag = true
                        } else if task.get_pending_collectibles(&collectible).is_none() {
                            // A pending collectible hasn't been sent to the uppers yet. That's only
                            // allowed while the task is dirty, which
                            // `check_pending_collectibles_invariant` checks.
                            panic!(
                                "Task {} has a collectible {:?} that is not in any upper task",
                                task_id, collectible
                            );
                        }
                    }
                }
                // A negative pending change is a collectible the uppers still see, but that is no
                // longer emitted (or aggregated) by this task.
                for (&collectible, &count) in task.iter_pending_collectibles() {
                    if count < 0
                        && let Some((flag, _)) = collectibles.get_mut(&collectible)
                    {
                        *flag = true
                    }
                }

                let is_dirty = task.has_dirty();
                let has_dirty_container = task.has_dirty_containers();
                let should_be_in_upper = is_dirty || has_dirty_container;

                let aggregation_number = get_aggregation_number(&task);
                if is_aggregating_node(aggregation_number) {
                    aggregated_nodes.insert(task_id);
                }
                // println!(
                //     "{task_id}: {} agg_num = {aggregation_number}, uppers = {:#?}",
                //     ctx.get_task_description(task_id),
                //     uppers
                // );

                for child_id in task.iter_children() {
                    // println!("{task_id}: child -> {child_id}");
                    if visited.insert(child_id) {
                        queue.push_back(child_id);
                    }
                }
                drop(task);

                if let Err(message) =
                    operation::check_pending_collectibles_invariant(&mut ctx, task_id)
                {
                    panic!("{message}");
                }

                if should_be_in_upper {
                    for upper_id in uppers {
                        let upper = ctx.task(upper_id, TaskDataCategory::All);
                        let in_upper = upper
                            .get_aggregated_dirty_containers(&task_id)
                            .is_some_and(|&dirty| dirty > 0);
                        if !in_upper {
                            let containers: Vec<_> = upper
                                .iter_aggregated_dirty_containers()
                                .map(|(&k, &v)| (k, v))
                                .collect();
                            let upper_task_desc = upper.get_task_description();
                            drop(upper);
                            panic!(
                                "Task {} ({}) is dirty, but is not listed in the upper task {} \
                                 ({})\nThese dirty containers are present:\n{:#?}",
                                task_id,
                                ctx.task(task_id, TaskDataCategory::Data)
                                    .get_task_description(),
                                upper_id,
                                upper_task_desc,
                                containers,
                            );
                        }
                    }
                }
            }

            for (collectible, (flag, task_ids)) in collectibles {
                if !flag {
                    use std::io::Write;
                    let mut stdout = stdout().lock();
                    writeln!(
                        stdout,
                        "{:?} that is not emitted in any child task but in these aggregated \
                         tasks: {:#?}",
                        collectible,
                        task_ids
                            .iter()
                            .map(|t| format!(
                                "{t} {}",
                                ctx.task(*t, TaskDataCategory::Data).get_task_description()
                            ))
                            .collect::<Vec<_>>()
                    )
                    .unwrap();

                    let task_id = collectible.cell.task;
                    let mut queue = {
                        let task = ctx.task(task_id, TaskDataCategory::All);
                        get_uppers(&task)
                    };
                    let mut visited = FxHashSet::default();
                    for &upper_id in queue.iter() {
                        visited.insert(upper_id);
                        writeln!(stdout, "{task_id:?} -> {upper_id:?}").unwrap();
                    }
                    while let Some(task_id) = queue.pop() {
                        let task = ctx.task(task_id, TaskDataCategory::All);
                        let desc = task.get_task_description();
                        let aggregated_collectible = task
                            .get_aggregated_collectibles(&collectible)
                            .copied()
                            .unwrap_or_default();
                        let uppers = get_uppers(&task);
                        drop(task);
                        writeln!(
                            stdout,
                            "upper {task_id} {desc} collectible={aggregated_collectible}"
                        )
                        .unwrap();
                        if task_ids.contains(&task_id) {
                            writeln!(
                                stdout,
                                "Task has an upper connection to an aggregated task that doesn't \
                                 reference it. Upper connection is invalid!"
                            )
                            .unwrap();
                        }
                        for upper_id in uppers {
                            writeln!(stdout, "{task_id:?} -> {upper_id:?}").unwrap();
                            if !visited.contains(&upper_id) {
                                queue.push(upper_id);
                            }
                        }
                    }
                    panic!("See stdout for more details");
                }
            }
        }
    }

    fn assert_not_persistent_calling_transient(&self, parent_id: Option<TaskId>, child_id: TaskId) {
        if let Some(parent_id) = parent_id
            && !parent_id.is_transient()
            && child_id.is_transient()
        {
            self.panic_persistent_calling_transient(
                self.debug_get_task_description(parent_id),
                self.debug_get_cached_task_type(child_id).as_deref(),
            );
        }
    }

    fn panic_persistent_calling_transient(
        &self,
        parent: String,
        child: Option<&CachedTaskType>,
    ) -> ! {
        panic!(
            "Persistent task {} is not allowed to call, read, or connect to transient task {}.",
            parent,
            child.map_or("unknown", |t| t.get_name()),
        );
    }

    fn assert_valid_collectible(&self, task_id: TaskId, collectible: RawVc) {
        // these checks occur in a potentially hot codepath, but they're cheap
        let Some((col_task_id, _)) = collectible.as_task_cell() else {
            // This should never happen: The collectible APIs use ResolvedVc
            let task_info = if let Some(col_task_ty) = collectible
                .try_get_task_id()
                .map(|t| self.debug_get_task_description(t))
            {
                Cow::Owned(format!(" (return type of {col_task_ty})"))
            } else {
                Cow::Borrowed("")
            };
            panic!("Collectible{task_info} must be a ResolvedVc")
        };
        if col_task_id.is_transient() && !task_id.is_transient() {
            // this should never happen: How would a persistent function get a transient Vc?
            panic!(
                "Collectible is transient; transient collectibles cannot be emitted from \
                 persistent tasks"
            )
        }
    }
}

impl Backend for TurboTasksBackend {
    fn startup(&self, turbo_tasks: &TurboTasks<Self>) {
        self.startup(turbo_tasks);
    }

    fn stopping(&self, _turbo_tasks: &TurboTasks<Self>) {
        self.stopping();
    }

    fn stop(&self, turbo_tasks: &TurboTasks<Self>) {
        self.stop(turbo_tasks);
    }

    fn idle_start(&self, turbo_tasks: &TurboTasks<Self>) {
        self.idle_start(turbo_tasks);
    }

    fn idle_end(&self, turbo_tasks: &TurboTasks<Self>) {
        self.idle_end(turbo_tasks);
    }

    fn get_or_create_task(
        &self,
        native_fn: &'static NativeFunction,
        this: Option<RawVc>,
        arg: &mut dyn DynTaskInputsStorage,
        parent_task: Option<TaskId>,
        persistence: TaskPersistence,
        turbo_tasks: &TurboTasks<Self>,
    ) -> TaskId {
        self.get_or_create_task(native_fn, this, arg, parent_task, persistence, turbo_tasks)
    }

    fn invalidate_task(&self, task_id: TaskId, turbo_tasks: &TurboTasks<Self>) {
        self.invalidate_task(task_id, turbo_tasks);
    }

    fn invalidate_tasks(&self, tasks: &[TaskId], turbo_tasks: &TurboTasks<Self>) {
        self.invalidate_tasks(tasks, turbo_tasks);
    }

    fn mutate_interior(
        &self,
        task_id: TaskId,
        mutate: &mut dyn FnMut() -> SmallVec<[TaskId; 4]>,
        turbo_tasks: &TurboTasks<Self>,
    ) {
        self.mutate_interior(task_id, mutate, turbo_tasks);
    }

    fn task_execution_canceled(&self, task: TaskId, turbo_tasks: &TurboTasks<Self>) {
        self.task_execution_canceled(task, turbo_tasks)
    }

    fn try_start_task_execution(
        &self,
        task_id: TaskId,
        priority: TaskPriority,
        turbo_tasks: &TurboTasks<Self>,
    ) -> Option<TaskExecutionSpec<'_>> {
        self.try_start_task_execution(task_id, priority, turbo_tasks)
    }

    fn task_execution_completed(
        &self,
        task_id: TaskId,
        result: Result<RawVc, TurboTasksExecutionError>,
        cell_counters: &AutoMap<ValueTypeId, u32, BuildHasherDefault<FxHasher>, 8>,
        has_provisional_reads: bool,
        #[cfg(feature = "verify_determinism")] stateful: bool,
        has_invalidator: bool,
        turbo_tasks: &TurboTasks<Self>,
    ) -> Option<TaskPriority> {
        self.task_execution_completed(
            task_id,
            result,
            cell_counters,
            has_provisional_reads,
            #[cfg(feature = "verify_determinism")]
            stateful,
            has_invalidator,
            turbo_tasks,
        )
    }

    type BackendJob = TurboTasksBackendJob;

    fn run_backend_job<'a>(
        &'a self,
        job: Self::BackendJob,
        turbo_tasks: &'a TurboTasks<Self>,
    ) -> Pin<Box<dyn Future<Output = ()> + Send + 'a>> {
        self.run_backend_job(job, turbo_tasks)
    }

    fn try_read_task_output(
        &self,
        task_id: TaskId,
        reader: Option<TaskId>,
        options: ReadOutputOptions,
        turbo_tasks: &TurboTasks<Self>,
    ) -> Result<ReadOutcome<RawVc>> {
        self.try_read_task_output(task_id, reader, options, turbo_tasks)
    }

    fn try_read_task_cell(
        &self,
        task_id: TaskId,
        cell: CellId,
        reader: Option<TaskId>,
        options: ReadCellOptions,
        turbo_tasks: &TurboTasks<Self>,
    ) -> Result<ReadOutcome<TypedCellContent>> {
        self.try_read_task_cell(task_id, reader, cell, options, turbo_tasks)
    }

    fn refine_provisional_cell_dependency(
        &self,
        task_id: TaskId,
        cell: CellId,
        reader: TaskId,
        id: u32,
        keys: impl IntoIterator<Item = CellKey, IntoIter: Clone>,
        turbo_tasks: &TurboTasks<Self>,
    ) -> Result<()> {
        self.refine_provisional_cell_dependency(task_id, cell, reader, id, keys, turbo_tasks)
    }

    fn try_read_own_task_cell(
        &self,
        task_id: TaskId,
        cell: CellId,
        turbo_tasks: &TurboTasks<Self>,
    ) -> Result<TypedCellContent> {
        self.try_read_own_task_cell(task_id, cell, turbo_tasks)
    }

    fn drop_task_cell_content_hint(
        &self,
        task_id: TaskId,
        cell: CellId,
        turbo_tasks: &TurboTasks<Self>,
    ) -> Result<()> {
        self.drop_task_cell_content_hint(task_id, cell, turbo_tasks)
    }

    fn read_task_collectibles(
        &self,
        task_id: TaskId,
        collectible_type: TraitTypeId,
        reader: Option<TaskId>,
        turbo_tasks: &TurboTasks<Self>,
    ) -> AutoMap<RawVc, i32, BuildHasherDefault<FxHasher>, 1> {
        self.read_task_collectibles(task_id, collectible_type, reader, turbo_tasks)
    }

    fn emit_collectible(
        &self,
        collectible_type: TraitTypeId,
        collectible: RawVc,
        task_id: TaskId,
        turbo_tasks: &TurboTasks<Self>,
    ) {
        self.emit_collectible(collectible_type, collectible, task_id, turbo_tasks)
    }

    fn unemit_collectible(
        &self,
        collectible_type: TraitTypeId,
        collectible: RawVc,
        count: u32,
        task_id: TaskId,
        turbo_tasks: &TurboTasks<Self>,
    ) {
        self.unemit_collectible(collectible_type, collectible, count, task_id, turbo_tasks)
    }

    fn unemit_collectibles(
        &self,
        collectible_type: TraitTypeId,
        collectibles: &TaskCollectiblesMap,
        task_id: TaskId,
        turbo_tasks: &TurboTasks<Self>,
    ) {
        self.unemit_collectibles(collectible_type, collectibles, task_id, turbo_tasks)
    }

    fn update_task_cell(
        &self,
        task_id: TaskId,
        cell: CellId,
        content: CellContent,
        updated_key_hashes: Option<SmallVec<[u32; 2]>>,
        content_hash: Option<CellHash>,
        verification_mode: VerificationMode,
        turbo_tasks: &TurboTasks<Self>,
    ) {
        self.update_task_cell(
            task_id,
            cell,
            content,
            updated_key_hashes,
            content_hash,
            verification_mode,
            turbo_tasks,
        );
    }

    fn mark_own_task_as_finished(&self, task_id: TaskId, turbo_tasks: &TurboTasks<Self>) {
        self.mark_own_task_as_finished(task_id, turbo_tasks);
    }

    fn pin_task_for_gc(&self, task: TaskId, turbo_tasks: &TurboTasks<Self>) {
        self.pin_task_for_gc(task, turbo_tasks);
    }

    fn unpin_task_for_gc(&self, task: TaskId, turbo_tasks: &TurboTasks<Self>) {
        self.unpin_task_for_gc(task, turbo_tasks);
    }

    fn connect_task(
        &self,
        task: TaskId,
        parent_task: Option<TaskId>,
        turbo_tasks: &TurboTasks<Self>,
    ) {
        self.connect_task(task, parent_task, turbo_tasks);
    }

    fn create_transient_task(
        &self,
        task_type: TransientTaskType,
        _turbo_tasks: &TurboTasks<Self>,
    ) -> TaskId {
        self.create_transient_task(task_type)
    }

    fn dispose_root_task(&self, task_id: TaskId, turbo_tasks: &TurboTasks<Self>) {
        self.dispose_root_task(task_id, turbo_tasks);
    }

    fn task_statistics(&self) -> &TaskStatisticsApi {
        &self.task_statistics
    }

    fn is_tracking_dependencies(&self) -> bool {
        self.options.dependency_tracking
    }

    fn get_task_name(&self, task: TaskId, turbo_tasks: &TurboTasks<Self>) -> String {
        self.get_task_name(task, turbo_tasks)
    }
}

// from https://github.com/tokio-rs/tokio/blob/29cd6ec1ec6f90a7ee1ad641c03e0e00badbcb0e/tokio/src/time/instant.rs#L57-L63
fn far_future() -> Instant {
    // Roughly 30 years from now.
    // API does not provide a way to obtain max `Instant`
    // or convert specific date in the future to instant.
    // 1000 years overflows on macOS, 100 years overflows on FreeBSD.
    Instant::now() + Duration::from_secs(86400 * 365 * 30)
}

#[cfg(test)]
mod persist_failure_tests {
    use turbo_tasks::{TaskId, TurboTasks};

    use crate::{
        backend::{
            BackendOptions, LastPersistenceStatus, SnapshotReason, StorageMode, TurboTasksBackend,
            storage::SpecificTaskDataCategory,
        },
        noop_backing_storage,
    };

    /// A failed persist (the noop backing storage rejects writes) disables persisting for the
    /// session: a later snapshot doesn't start, so it leaves the task's modification as it is.
    #[tokio::test(flavor = "multi_thread")]
    async fn failed_persist_disables_persisting() {
        let tt = TurboTasks::new(TurboTasksBackend::new(
            BackendOptions {
                storage_mode: Some(StorageMode::ReadWrite),
                num_workers: Some(1),
                small_preallocation: true,
                ..Default::default()
            },
            noop_backing_storage(),
        ));
        let backend = tt.backend();
        let modify = |id: u32| {
            let task_id = TaskId::new(id).unwrap();
            let mut task = backend.storage.access_mut(task_id);
            let _ = task.track_modification(SpecificTaskDataCategory::Data, "test");
            task_id
        };

        let status = || *backend.snapshot_in_progress.lock();

        modify(1);
        assert_eq!(status(), LastPersistenceStatus::Ok);
        let _ = backend.snapshot_and_evict_for_testing(&tt);
        assert_eq!(status(), LastPersistenceStatus::Failed);

        let task_id = modify(2);
        let result = backend
            .snapshot_and_persist(None, SnapshotReason::Test, &tt)
            .expect("a disabled persist is skipped, not an error");
        assert!(result.is_none(), "persisting must stay disabled");
        assert_eq!(status(), LastPersistenceStatus::Failed);
        let task = backend.storage.access_mut(task_id);
        assert!(
            task.flags.data_modified(),
            "the second snapshot must not start"
        );
        assert!(!task.flags.any_snapshot_pending());
    }
}

#[cfg(test)]
mod deferred_edges_tests {
    use std::time::Duration;

    use turbo_tasks::{TaskId, TurboTasks};

    use crate::{
        backend::{
            BackendOptions, SnapshotReason, StorageMode, TaskDataCategory, TurboTasksBackend,
            deferred_edges::DeferredEdge, operation::ExecuteContext,
            storage_schema::TaskStorageAccessors,
        },
        noop_backing_storage,
    };

    /// An edge buffered while a snapshot waits for an admitted operation is applied inside the
    /// snapshot's exclusion phase, after the operation finished and before tasks are captured.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn snapshot_applies_edges_buffered_while_it_waits() {
        let tt = TurboTasks::new(TurboTasksBackend::new(
            BackendOptions {
                // `ReadWrite` snapshots during the session. The noop backing storage rejects the
                // write, which happens after the exclusion phase this test checks.
                storage_mode: Some(StorageMode::ReadWrite),
                num_workers: Some(2),
                small_preallocation: true,
                gc: Some(false),
                ..Default::default()
            },
            noop_backing_storage(),
        ));
        let backend = tt.backend();
        let Some(deferred) = &backend.deferred_edges else {
            // Disabled with `TURBO_ENGINE_DEFERRED_EDGES=0`.
            return;
        };
        let target = TaskId::new(1).unwrap();
        let reader = TaskId::new(2).unwrap();
        for id in [target, reader] {
            backend
                .storage
                .access_mut(id)
                .flags
                .set_restored(TaskDataCategory::All);
        }

        // An admitted operation, like a read in flight.
        let operation = ExecuteContext::new(&tt);
        let snapshot = tokio::task::spawn_blocking({
            let tt = tt.clone();
            move || {
                let _ = tt
                    .backend()
                    .snapshot_and_persist(None, SnapshotReason::Test, &tt);
            }
        });
        tokio::time::timeout(Duration::from_secs(10), async {
            while !backend.snapshot_coord.is_waiting_for_operations() {
                tokio::task::yield_now().await;
            }
        })
        .await
        .expect("the snapshot waits for the operation");

        // The operation buffers an edge while the snapshot waits, holding a shared lock on the
        // read task like a deferred read.
        backend.storage.with_task(target, |_| {
            deferred.push(DeferredEdge::Output { target, reader });
        });
        drop(operation);
        snapshot.await.unwrap();

        assert!(
            deferred.is_empty(),
            "the snapshot applies all buffered edges"
        );
        let mut ctx = ExecuteContext::new(&tt);
        let task = ctx.task(target, TaskDataCategory::All);
        assert_eq!(task.iter_output_dependent().collect::<Vec<_>>(), [reader]);
    }
}
