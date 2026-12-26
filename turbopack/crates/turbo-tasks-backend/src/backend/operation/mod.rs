//! Task graph operations.
//!
//! All mutations to the task graph go through the functions and queues defined in this module,
//! e.g. [`invalidate()`], [`update_cell()`], [`connect_child()`] and the
//! [`AggregationUpdateQueue`].
//!
//! [`ExecuteContext`] provides task locking, lazy restoration from the backing storage, and
//! scheduling. A top-level context holds an operation guard from the snapshot coordinator, so
//! snapshots and GC wait while the graph is being changed. [`TaskGuard`] provides access to a
//! single locked task's storage.

mod aggregation_edge;
mod aggregation_update;
mod cleanup_old_edges;
mod connect_child;
mod connect_children;
mod invalidate;
mod leaf_distance_update;
mod prepare_new_children;
mod update_cell;
mod update_collectible;
use std::{
    fmt::{Debug, Display, Formatter},
    marker::PhantomData,
    ops::DerefMut,
    sync::{Arc, OnceLock},
};

use anyhow::{Context, Result};
use parking_lot::RwLockReadGuard;
use tracing::info_span;
#[cfg(feature = "trace_prepare_tasks")]
use tracing::trace_span;
use turbo_persistence::CacheFileUnreadable;
use turbo_tasks::{
    CellId, CellKey, DynTaskInputs, FxIndexMap, RawVc, SharedReference, TaskExecutionReason,
    TaskId, TaskPriority, TurboTasks, TurboTasksCallApi, ValueTypePersistence,
    cached_task_type::CachedTaskTypeArc, macro_helpers::NativeFunction,
};

#[cfg(any(test, feature = "verify_aggregation_graph"))]
pub use self::aggregation_edge::{TaskAggregationEdges, verify_aggregation_edges};
#[cfg(not(target_family = "wasm"))]
pub use self::aggregation_update::aggregation_queue;
#[cfg(feature = "verify_aggregation_graph")]
pub use self::aggregation_update::check_pending_collectibles_invariant;
pub use self::aggregation_update::{AggregationUpdateQueue, ComputeDirtyAndCleanUpdate};
use crate::{
    backend::{
        EventDescription, TaskDataCategory, TurboTasksBackend,
        cell_data::CellData,
        snapshot_coordinator::{OperationGuard, SnapshotPhase},
        storage::{SpecificTaskDataCategory, StorageWriteGuard, TaskEntryGuard, TrackOutcome},
        storage_schema::{TaskStorage, TaskStorageAccessors},
    },
    data::{CellRef, CollectibleRef, Dirtyness, InProgressState, TransientTask},
};

/// Whether an [`ExecuteContext`] task open may create the task, requires it to already exist, or
/// tolerates its absence. A private impl detail behind the three public methods
/// ([`ExecuteContext::task`] = `MustExist`, [`ExecuteContext::task_or_create`] =
/// `MaybeCreate`, [`ExecuteContext::try_task`] = `AllowMissing`).
#[derive(Copy, Clone, Debug, PartialEq, Eq)]
enum TaskAccess {
    /// Open the task, creating it if it does not exist: `access_mut` inserts a blank entry, then
    /// the requested category is restored from disk (staying empty if there is nothing on disk).
    MaybeCreate,
    /// Open a task the caller expects to **already exist** (resident, or restorable from disk).
    /// A missing requested category's disk key is a stale reference, even if the other category
    /// exists, and this refuses to fabricate a blank for it.
    ///
    /// This is very much expressing a 'foreign key constraint' on the database.
    MustExist,
    /// Open a task that may legitimately be gone, soft-deleted, or missing a requested category.
    AllowMissing,
}

/// Counter that tracks how many task guards are alive, detecting concurrent access.
///
/// In release builds all methods are no-ops and the struct is zero-sized, so there is no runtime
/// cost.

#[derive(Clone)]
struct TaskLockCounter(#[cfg(debug_assertions)] std::sync::Arc<std::sync::atomic::AtomicU8>);

impl TaskLockCounter {
    fn new() -> Self {
        Self(
            #[cfg(debug_assertions)]
            std::sync::Arc::new(std::sync::atomic::AtomicU8::new(0)),
        )
    }

    /// Increment the count by 1 and panic if concurrent access is detected.
    fn acquire(&self) {
        #[cfg(debug_assertions)]
        if self.0.fetch_add(1, std::sync::atomic::Ordering::AcqRel) != 0 {
            panic!(
                "Concurrent task lock acquisition detected. This is not allowed and indicates a \
                 bug. It can lead to deadlocks."
            );
        }
    }

    /// Increment the count by `n` and panic if concurrent access is detected.
    fn acquire_multiple(&self, n: u8) {
        let _ = n; // silence warning
        #[cfg(debug_assertions)]
        if self.0.fetch_add(n, std::sync::atomic::Ordering::AcqRel) != 0 {
            panic!(
                "Concurrent task lock acquisition detected. This is not allowed and indicates a \
                 bug. It can lead to deadlocks."
            );
        }
    }

    /// Increment the count from 1 to 2, for a second guard taken while exactly one is held (see
    /// [`ExecuteContext::task_pair_upgrade`]). Panics if a different number of guards is alive.
    fn acquire_second(&self) {
        #[cfg(debug_assertions)]
        if self.0.fetch_add(1, std::sync::atomic::Ordering::AcqRel) != 1 {
            panic!(
                "Concurrent task lock acquisition detected. This is not allowed and indicates a \
                 bug. It can lead to deadlocks."
            );
        }
    }

    /// Decrement the count by 1.
    fn release(&self) {
        #[cfg(debug_assertions)]
        self.0.fetch_sub(1, std::sync::atomic::Ordering::AcqRel);
    }
}

thread_local! {
    /// Set while this thread runs an interior mutation; see [`InteriorMutationScope`].
    #[cfg(debug_assertions)]
    static IN_INTERIOR_MUTATION: std::cell::Cell<bool> = const { std::cell::Cell::new(false) };
}

/// Marks the current thread as running an `InteriorMutator::mutate` closure, so that debug builds
/// can catch the closure calling back into the backend.
///
/// The closure usually holds the lock of the interior state (e.g. of a `State`). Encoding a task
/// takes that lock while holding the task's lock, so taking task locks in the closure could
/// deadlock.
///
/// The flag is thread-local, so the scope is `!Send`: it must be dropped on the thread that
/// entered it.
pub(crate) struct InteriorMutationScope(PhantomData<*const ()>);

impl InteriorMutationScope {
    pub(crate) fn enter() -> Self {
        #[cfg(debug_assertions)]
        IN_INTERIOR_MUTATION.with(|flag| {
            assert!(!flag.get(), "interior mutations must not nest");
            flag.set(true);
        });
        Self(PhantomData)
    }

    fn debug_assert_not_inside() {
        #[cfg(debug_assertions)]
        assert!(
            !IN_INTERIOR_MUTATION.with(|flag| flag.get()),
            "turbo-tasks was called from inside an `InteriorMutator::mutate` closure (such as a \
             `State` update), which must not call back into turbo-tasks: it could deadlock \
             against a snapshot that encodes the changed value. Do that work before or after."
        );
    }
}

#[cfg(debug_assertions)]
impl Drop for InteriorMutationScope {
    fn drop(&mut self) {
        IN_INTERIOR_MUTATION.with(|flag| flag.set(false));
    }
}

/// Execution environment for graph operations.
///
/// Provides task locking, batched restoration from the backing storage, and scheduling. Operations
/// access task data exclusively through the [`TaskGuard`]s it hands out.
pub struct ExecuteContext<'e> {
    turbo_tasks: &'e TurboTasks<TurboTasksBackend>,
    gc_collectible: Option<&'e dyn Fn(TaskId)>,
    /// Held until all graph changes made by this context have completed.
    _operation_guard: Option<OperationGuard<'e>>,
    /// Held by contexts built through `TurboTasksBackend::try_execute_context`, so that storage
    /// teardown in `stop()` waits for this context to be dropped.
    _shutdown_guard: Option<RwLockReadGuard<'e, bool>>,
    task_lock_counter: TaskLockCounter,
    /// Overrides the current task priority, which is otherwise read from the task-local task
    /// state. Set for work that runs off the calling task's thread (see
    /// [`ExecuteContext::with_current_task_priority`] and [`ExecuteContext::child_context`]).
    current_task_priority: Option<TaskPriority>,
}

impl<'e> ExecuteContext<'e> {
    pub(super) fn new(turbo_tasks: &'e TurboTasks<TurboTasksBackend>) -> Self {
        InteriorMutationScope::debug_assert_not_inside();
        Self {
            turbo_tasks,
            gc_collectible: None,
            _operation_guard: turbo_tasks.backend().start_operation(),
            _shutdown_guard: None,
            task_lock_counter: TaskLockCounter::new(),
            current_task_priority: None,
        }
    }

    /// Makes [`ExecuteContext::get_current_task_priority`] return `priority` instead of reading
    /// it from the task-local task state. Used when the work runs on another thread than the
    /// calling task, where that task-local is not available.
    pub(super) fn with_current_task_priority(mut self, priority: TaskPriority) -> Self {
        self.current_task_priority = Some(priority);
        self
    }

    /// Like [`ExecuteContext::new`], but owns the shutdown read guard that
    /// [`TurboTasksBackend::try_execute_context`] acquired, keeping `stop()` out until this
    /// context is dropped.
    pub(super) fn new_with_shutdown_guard(
        turbo_tasks: &'e TurboTasks<TurboTasksBackend>,
        shutdown_guard: RwLockReadGuard<'e, bool>,
    ) -> Self {
        Self {
            _shutdown_guard: Some(shutdown_guard),
            ..Self::new(turbo_tasks)
        }
    }

    /// Like [`ExecuteContext::new`], but reports tasks that may have become collectible to
    /// `gc_collectible`, like the context of the garbage collector does.
    #[cfg(test)]
    pub(super) fn new_with_gc_collectible_for_testing(
        turbo_tasks: &'e TurboTasks<TurboTasksBackend>,
        gc_collectible: &'e dyn Fn(TaskId),
    ) -> Self {
        Self {
            gc_collectible: Some(gc_collectible),
            ..Self::new(turbo_tasks)
        }
    }

    /// Constructs a context that does NOT take an operation guard, for use by the garbage
    /// collector while it holds the coordinator's exclusion phase.
    ///
    /// The exclusion excludes all concurrent operations and task execution, so taking an operation
    /// guard here would deadlock. Requiring `&SnapshotPhase` makes that a type-level obligation:
    /// the caller cannot construct this context without actually holding the exclusion.
    pub(super) fn new_for_gc(
        turbo_tasks: &'e TurboTasks<TurboTasksBackend>,
        _phase: &'e SnapshotPhase<'_>,
        gc_collectible: &'e dyn Fn(TaskId),
    ) -> Self {
        Self {
            turbo_tasks,
            gc_collectible: Some(gc_collectible),
            _operation_guard: None,
            _shutdown_guard: None,
            task_lock_counter: TaskLockCounter::new(),
            current_task_priority: None,
        }
    }

    fn backend(&self) -> &'e TurboTasksBackend {
        self.turbo_tasks.backend()
    }

    #[track_caller]
    fn open_task(
        &mut self,
        task_id: TaskId,
        category: TaskDataCategory,
        access: TaskAccess,
    ) -> Option<TaskGuard<'e>> {
        self.task_lock_counter.acquire();

        let mut task = self.backend().storage.access_entry_mut(task_id);
        if task.flags.deleted() {
            // Treat deleted tasks under AllowMissing as missing
            if access == TaskAccess::AllowMissing {
                self.task_lock_counter.release();
                return None;
            }
            // Outside of GC nothing can reach a collected task through `task`/`task_or_create`:
            // GC tears down every edge to it and removes it from `task_cache` while operations are
            // excluded, and `task_by_type` skips it. GC itself opens tasks it is concurrently
            // collecting, e.g. to scrub the reverse halves of their edges.
            if self.gc_collectible.is_none() {
                panic_deleted_task(task_id, access);
            }
        }
        if task.flags.is_restored(category) {
            return Some(TaskGuard::new(
                task.into_write_guard(),
                task_id,
                category,
                self.task_lock_counter.clone(),
            ));
        }

        if !self.can_restore(task_id) {
            // Such a task is fully restored from creation and never evicted, so one that is not
            // restored was never created or has been collected.
            if access == TaskAccess::MaybeCreate {
                task.flags.set_restored(TaskDataCategory::All);
                return Some(TaskGuard::new(
                    task.into_write_guard(),
                    task_id,
                    category,
                    self.task_lock_counter.clone(),
                ));
            }
            handle_missing_task(task, task_id, access, "task");
            self.task_lock_counter.release();
            return None;
        }

        // A disk read returning no key is conclusive for MustExist/AllowMissing, even if another
        // category was resident. Newly initialized tasks are already fully restored.
        let (task, outcome) = self
            .restore_task(task_id, category, task, access)
            .unwrap_or_else(|e| {
                self.backend().backing_storage.panic_on_read_error(
                    format_args!("Failed to restore {category:?} for task {task_id}"),
                    e,
                )
            });
        if outcome.missing_on_disk {
            handle_missing_task(task, task_id, access, "task");
            self.task_lock_counter.release();
            return None;
        }
        Some(TaskGuard::new(
            task.into_write_guard(),
            task_id,
            category,
            self.task_lock_counter.clone(),
        ))
    }

    /// Whether a task that is not restored could be restored from disk. Transient tasks, and every
    /// task when there is no backing storage, are fully restored from creation and never evicted.
    fn can_restore(&self, task_id: TaskId) -> bool {
        !task_id.is_transient() && self.backend().should_restore()
    }

    /// Reads the requested category from persistent storage. Under the task existence contract,
    /// an absent category key means the task is missing, regardless of the other category.
    fn restore_task_data(
        &self,
        task_id: TaskId,
        category: SpecificTaskDataCategory,
    ) -> Result<Option<TaskStorage>> {
        debug_assert!(
            self.backend().should_restore(),
            "restore_task_data called when should_restore() is false"
        );
        #[cfg(test)]
        restore_lookup_counts::record(false);
        self.backend()
            .backing_storage
            .lookup_data(task_id, category)
            .with_context(|| format!("Failed to restore {category:?} for {task_id}"))
    }

    /// Batched [`Self::restore_task_data`]. Calls `on_result` with the index of each id and its
    /// storage, or `None` where the requested category has no disk key. See
    /// [`TurboBackingStorage::batch_lookup_data`](crate::kv_backing_storage::TurboBackingStorage::batch_lookup_data)
    /// for how `on_result` is called.
    fn restore_task_data_batch(
        &self,
        task_ids: &[TaskId],
        category: SpecificTaskDataCategory,
        on_result: impl Fn(usize, Option<TaskStorage>) -> Result<()> + Sync,
    ) -> Result<()> {
        debug_assert!(task_ids.len() > 1, "Use restore_task_data for single task");
        debug_assert!(
            self.backend().should_restore(),
            "restore_task_data_batch called when should_restore() is false"
        );
        #[cfg(test)]
        restore_lookup_counts::record(true);
        self.backend()
            .backing_storage
            .batch_lookup_data(task_ids, category, on_result)
            .with_context(|| {
                format!(
                    "Failed to restore {category:?} for batch of {} tasks",
                    task_ids.len()
                )
            })
    }

    /// Restores `category` of a restorable task: reads every missing category no other thread is
    /// restoring, and waits for the rest.
    ///
    /// A missing requested category is conclusive for `MustExist` and `AllowMissing`, even if a
    /// peer is restoring the other category. The restoring bits are cleared and the task guard is
    /// returned for the caller to handle missing under the lock. `MaybeCreate` restores only the
    /// requested categories, using empty storage for absent keys. This is distinct from normal
    /// task creation, which initializes both categories before publishing the task id.
    fn restore_task(
        &self,
        task_id: TaskId,
        category: TaskDataCategory,
        mut task: TaskEntryGuard<'e>,
        access: TaskAccess,
    ) -> Result<(TaskEntryGuard<'e>, RestoreOutcome)> {
        debug_assert!(self.can_restore(task_id));
        let mut outcome = RestoreOutcome {
            missing_on_disk: false,
        };
        loop {
            // A peer that finished restoring may have provided the requested category.
            // A missing read instead leaves its category unrestored until the caller handles it.
            if task.flags.is_restored(category) {
                break;
            }
            let needs_data = category.includes_data() && !task.flags.data_restored();
            let needs_meta = category.includes_meta() && !task.flags.meta_restored();
            let peer_restoring_data = needs_data && task.flags.data_restoring();
            let peer_restoring_meta = needs_meta && task.flags.meta_restoring();
            // Claim categories no one else is restoring.
            let do_data = needs_data && !peer_restoring_data;
            let do_meta = needs_meta && !peer_restoring_meta;

            if do_data || do_meta {
                if do_data {
                    task.flags.set_data_restoring(true);
                }
                if do_meta {
                    task.flags.set_meta_restoring(true);
                }
                // Drop lock while doing I/O.
                drop(task);
                let storage_data = do_data
                    .then(|| self.restore_task_data(task_id, SpecificTaskDataCategory::Data));
                let storage_meta = do_meta
                    .then(|| self.restore_task_data(task_id, SpecificTaskDataCategory::Meta));

                task = self.backend().storage.access_entry_mut(task_id);
                let missing = matches!(storage_data, Some(Ok(None)))
                    || matches!(storage_meta, Some(Ok(None)));
                let failed =
                    matches!(storage_data, Some(Err(_))) || matches!(storage_meta, Some(Err(_)));
                if missing && !failed && access != TaskAccess::MaybeCreate {
                    // No category can be published: an absent key makes the entire task missing.
                    // Stop immediately instead of re-reading an empty category while a peer owns
                    // the other one. Notify waiters after dropping all our restoring claims.
                    if do_data {
                        task.flags.set_data_restoring(false);
                    }
                    if do_meta {
                        task.flags.set_meta_restoring(false);
                    }
                    self.backend().storage.restored.notify(usize::MAX);
                    outcome.missing_on_disk = true;
                    return Ok((task, outcome));
                }
                let mut result = Ok(());
                for (storage, category) in [
                    (storage_data, SpecificTaskDataCategory::Data),
                    (storage_meta, SpecificTaskDataCategory::Meta),
                ] {
                    let Some(storage) = storage else { continue };
                    let applied = apply_restore_result(&mut task, storage, category);
                    result = result.and(applied);
                }
                // Keep the guard through return. Once the restoring bit is clear, eviction may
                // otherwise drop the category before this caller can use it.
                self.backend().storage.restored.notify(usize::MAX);
                if let Err(e) = result {
                    // An I/O error must not leave a category this call applied looking valid if the
                    // panic is caught. Categories that were already resident are left untouched.
                    if do_data {
                        task.flags.set_data_restored(false);
                    }
                    if do_meta {
                        task.flags.set_meta_restored(false);
                    }
                    return Err(e);
                }
                continue;
            }

            // Every missing category is being restored by another thread. If eviction or a
            // missing-task discard removes the category or the entry while we wait, the loop
            // restores again (and finds the task missing itself).
            // Register before dropping the lock: the restorer notifies only after re-acquiring it
            // to apply its result, so no wakeup can be lost.
            let listener = self.backend().storage.restored.listen();
            drop(task);
            {
                let _span = info_span!("blocking on another thread reading").entered();
                listener.wait();
            }
            task = self.backend().storage.access_entry_mut(task_id);
        }
        Ok((task, outcome))
    }

    /// [`Self::restore_task`] on a freshly acquired guard.
    fn restore_existing_task(
        &self,
        task_id: TaskId,
        category: TaskDataCategory,
        access: TaskAccess,
    ) -> Result<(TaskEntryGuard<'e>, RestoreOutcome)> {
        let task = self.backend().storage.access_entry_mut(task_id);
        self.restore_task(task_id, category, task, access)
    }

    /// Restores a batch of tasks, then hands each to `prepared_task_callback`.
    ///
    /// With [`TaskAccess::MustExist`], like [`ExecuteContext::task`], every task must have the
    /// requested category on disk if it is not resident; a missing key panics. With
    /// [`TaskAccess::AllowMissing`], like [`ExecuteContext::try_task`], a task that is soft-deleted
    /// or missing in memory and on disk is skipped instead (a missing one is discarded), and the
    /// callback is not called for it. `MaybeCreate` is not supported.
    ///
    /// `prepared_task_callback` must not panic. A missing key is reported only after every task in
    /// the batch has been handed off, so that panic leaves nothing behind. A panicking callback is
    /// a bug in the backend, which is expected to abort, and it gets no such care: one that runs in
    /// Phase 1a can leave restores this batch has already claimed with their restoring bits set,
    /// and any thread waiting on those tasks then waits forever.
    fn prepare_tasks_with_callback(
        &mut self,
        task_ids: impl IntoIterator<Item = (TaskId, TaskDataCategory)>,
        access: TaskAccess,
        reason: &'static str,
        mut prepared_task_callback: impl FnMut(
            &mut Self,
            TaskId,
            TaskDataCategory,
            StorageWriteGuard<'e>,
        ),
    ) {
        #[cfg(feature = "trace_prepare_tasks")]
        let _span = trace_span!("prepare_tasks_with_callback", reason).entered();
        debug_assert!(
            access != TaskAccess::MaybeCreate,
            "prepare_tasks_with_callback does not create tasks"
        );
        // Whether `task` is handed to the callback, under `AllowMissing` like `open_task`: a
        // soft-deleted task is treated as missing.
        let skip_deleted =
            |task: &TaskStorage| access == TaskAccess::AllowMissing && task.flags.deleted();

        // Fast path: no backing storage to restore from, so every task that exists is already
        // restored.
        if !self.backend().should_restore() {
            for (task_id, category) in task_ids {
                self.task_lock_counter.acquire();
                let task = self.backend().storage.access_entry_mut(task_id);
                if skip_deleted(&task) {
                    self.task_lock_counter.release();
                    continue;
                }
                if !task.flags.is_restored(category) {
                    if access == TaskAccess::MustExist {
                        panic_missing_task(task_id, reason);
                    }
                    handle_missing_task(task, task_id, access, reason);
                    self.task_lock_counter.release();
                    continue;
                }
                self.task_lock_counter.release();
                prepared_task_callback(self, task_id, category, task.into_write_guard());
            }
            return;
        }

        let mut data_count = 0;
        let mut meta_count = 0;
        let mut all_count = 0;
        let mut tasks = task_ids
            .into_iter()
            .filter(|&(task_id, category)| {
                self.task_lock_counter.acquire();
                let task = self.backend().storage.access_entry_mut(task_id);
                if skip_deleted(&task) {
                    self.task_lock_counter.release();
                    return false;
                }
                // Transient tasks are restored from creation and never evicted.
                if task_id.is_transient() || task.flags.is_restored(category) {
                    if !task.flags.is_restored(category) {
                        if access == TaskAccess::MustExist {
                            panic_missing_task(task_id, reason);
                        }
                        handle_missing_task(task, task_id, access, reason);
                        self.task_lock_counter.release();
                        return false;
                    }
                    self.task_lock_counter.release();
                    prepared_task_callback(self, task_id, category, task.into_write_guard());
                    return false;
                }
                self.task_lock_counter.release();
                true
            })
            .inspect(|(_, category)| match category {
                TaskDataCategory::Data => data_count += 1,
                TaskDataCategory::Meta => meta_count += 1,
                TaskDataCategory::All => all_count += 1,
            })
            .map(|(id, category)| TaskRestoreEntry {
                task_id: id,
                category,
                data_restore_result: OnceLock::new(),
                meta_restore_result: OnceLock::new(),
                wait_data: false,
                wait_meta: false,
                task_type: None,
                self_restored: false,
                failed: false,
            })
            .collect::<Vec<_>>();
        data_count += all_count;
        meta_count += all_count;

        let mut tasks_to_restore_for_data = Vec::with_capacity(data_count);
        let mut tasks_to_restore_for_data_indices = Vec::with_capacity(data_count);
        let mut tasks_to_restore_for_meta = Vec::with_capacity(meta_count);
        let mut tasks_to_restore_for_meta_indices = Vec::with_capacity(meta_count);

        // --- Phase 1a: Classify tasks under lock ---
        // Only claim reads after the ready-task callbacks above have finished, so callbacks
        // cannot block on a restore this batch has claimed but not yet started.
        let mut any_waiting = false;
        for (i, entry) in tasks.iter_mut().enumerate() {
            let task_id = entry.task_id;
            let category = entry.category;
            self.task_lock_counter.acquire();
            let mut task = self.backend().storage.access_mut(task_id);
            let mut ready = true;

            if category.includes_data() && !task.flags.data_restored() {
                ready = false;
                if task.flags.data_restoring() {
                    entry.wait_data = true;
                    any_waiting = true;
                } else {
                    task.flags.set_data_restoring(true);
                    tasks_to_restore_for_data.push(task_id);
                    tasks_to_restore_for_data_indices.push(i);
                }
            }
            if category.includes_meta() && !task.flags.meta_restored() {
                ready = false;
                if task.flags.meta_restoring() {
                    entry.wait_meta = true;
                    any_waiting = true;
                } else {
                    task.flags.set_meta_restoring(true);
                    tasks_to_restore_for_meta.push(task_id);
                    tasks_to_restore_for_meta_indices.push(i);
                }
            }
            self.task_lock_counter.release();
            // A peer may have completed the restore since filtering.
            if ready && !skip_deleted(&task) {
                prepared_task_callback(self, task_id, category, task);
            }
        }

        if tasks_to_restore_for_data.is_empty()
            && tasks_to_restore_for_meta.is_empty()
            && !any_waiting
        {
            return;
        }

        // --- Phase 1b: Batch I/O for tasks we claimed ---
        for (category, task_ids, indices) in [
            (
                SpecificTaskDataCategory::Data,
                &tasks_to_restore_for_data,
                &tasks_to_restore_for_data_indices,
            ),
            (
                SpecificTaskDataCategory::Meta,
                &tasks_to_restore_for_meta,
                &tasks_to_restore_for_meta_indices,
            ),
        ] {
            match task_ids.len() {
                0 => {}
                1 => {
                    let result = self.restore_task_data(task_ids[0], category);
                    *tasks[indices[0]].restore_result_mut(category) = OnceLock::from(result);
                }
                _ => {
                    // Each result is stored in its entry as soon as it is decoded, possibly
                    // concurrently. `batch_get` reports every index exactly once, so a
                    // duplicate or missing report is a bug and panics.
                    let batch_result = {
                        let tasks = &tasks;
                        self.restore_task_data_batch(task_ids, category, |i, storage| {
                            if tasks[indices[i]]
                                .restore_result(category)
                                .set(Ok(storage))
                                .is_err()
                            {
                                panic!(
                                    "Batch {category:?} restore reported task {} twice",
                                    task_ids[i]
                                );
                            }
                            Ok(())
                        })
                    };
                    match batch_result {
                        Ok(()) => {
                            for (&task_id, &idx) in task_ids.iter().zip(indices) {
                                if tasks[idx].restore_result(category).get().is_none() {
                                    panic!(
                                        "Batch {category:?} restore returned no result for task \
                                         {task_id}"
                                    );
                                }
                            }
                        }
                        Err(e) => {
                            // Batch failure: distribute the error to each affected task, replacing
                            // any result stored before the failure.
                            let msg = format!("{e:?}");
                            let unreadable_file =
                                CacheFileUnreadable::find(&e).map(|u| u.file_name().to_string());
                            for &idx in indices {
                                *tasks[idx].restore_result_mut(category) =
                                    OnceLock::from(Err(batch_restore_error(
                                        category.into(),
                                        &msg,
                                        unreadable_file.as_deref(),
                                    )));
                            }
                        }
                    }
                }
            }
        }

        // --- Phase 1c: Apply I/O results for tasks we restored ---
        // (callbacks are deferred to Phase 2 so we finish restoring — and notify waiters —
        // as early as possible)
        // Errors are collected rather than panicking immediately so that all tasks' restoring
        // bits are cleared first. Otherwise other threads waiting on those bits would hang.
        let mut any_self_restored = false;
        let mut restore_errors: Vec<(TaskId, &str, anyhow::Error)> = Vec::new();
        // Tasks that exist nowhere, reported once waiters are unblocked.
        let mut missing_tasks: Vec<TaskId> = Vec::new();
        for entry in &mut tasks {
            if entry.data_restore_result.get().is_none()
                && entry.meta_restore_result.get().is_none()
            {
                continue;
            }
            entry.self_restored = true;
            any_self_restored = true;
            let task_id = entry.task_id;

            self.task_lock_counter.acquire();
            let mut task = self.backend().storage.access_entry_mut(task_id);

            let has_error = matches!(entry.data_restore_result.get(), Some(Err(_)))
                || matches!(entry.meta_restore_result.get(), Some(Err(_)));
            let missing = !has_error
                && (matches!(entry.data_restore_result.get(), Some(Ok(None)))
                    || matches!(entry.meta_restore_result.get(), Some(Ok(None))));
            if missing {
                // No missing category may be published as restored, even if another category
                // was present on disk or a peer is still restoring it. Clear every claim before
                // notifying waiters and reporting the failure after this batch is processed.
                if entry.data_restore_result.take().is_some() {
                    task.flags.set_data_restoring(false);
                }
                if entry.meta_restore_result.take().is_some() {
                    task.flags.set_meta_restoring(false);
                }
                entry.failed = true;
                if access == TaskAccess::MustExist {
                    missing_tasks.push(task_id);
                }
                // Discards the entry, or clears its restored flags if another thread still holds
                // it.
                handle_missing_task(task, task_id, TaskAccess::AllowMissing, reason);
                self.task_lock_counter.release();
                continue;
            } else {
                let claimed_data = entry.data_restore_result.get().is_some();
                let claimed_meta = entry.meta_restore_result.get().is_some();
                if let Some(result) = entry.data_restore_result.take() {
                    match apply_restore_result(&mut task, result, SpecificTaskDataCategory::Data) {
                        Ok(()) => {
                            // Since we claimed this restore (data_restored() was false under the
                            // lock), the task type is always fresh here.
                            entry.task_type = task.get_persistent_task_type().cloned();
                        }
                        Err(e) => restore_errors.push((task_id, "data", e)),
                    }
                }
                if let Some(result) = entry.meta_restore_result.take()
                    && let Err(e) =
                        apply_restore_result(&mut task, result, SpecificTaskDataCategory::Meta)
                {
                    restore_errors.push((task_id, "meta", e));
                }
                if has_error {
                    // Only undo categories this batch applied; resident state is not ours.
                    if claimed_data {
                        task.flags.set_data_restored(false);
                    }
                    if claimed_meta {
                        task.flags.set_meta_restored(false);
                    }
                    entry.failed = true;
                }
            }

            // Drop the lock before notifying so woken threads don't
            // immediately contend on the same DashMap shard.
            drop(task);
            self.task_lock_counter.release();
        }

        // Notify all waiting threads once, after all tasks have been restored
        // (or had their restoring bits cleared on error).
        if any_self_restored {
            self.backend().storage.restored.notify(usize::MAX);
        }

        // --- Phase 2: Callbacks for tasks we restored ourselves ---
        // Separated from Phase 1c so that other threads are unblocked as early as possible.
        for entry in &tasks {
            if !entry.self_restored || entry.failed {
                continue;
            }
            // GC must not repopulate the task cache after releasing a restored task's lock: a peer
            // GC job may collect that task and remove its mapping before this insert runs.
            if self.gc_collectible.is_none()
                && let Some(task_type) = entry.task_type.clone()
            {
                // Insert into the task cache to avoid future lookups
                self.backend()
                    .storage
                    .task_cache
                    .entry(task_type)
                    .or_insert(entry.task_id);
            }
            // Only call the callback if no category is still being restored by another thread.
            // If so, Phase 3 calls the callback after all categories are fully restored.
            if !entry.wait_data && !entry.wait_meta {
                // Phase 1c already checked existence. This restores the category again if
                // eviction won the handoff.
                let task = match self.restore_existing_task(entry.task_id, entry.category, access) {
                    Ok((task, outcome)) => {
                        if access == TaskAccess::AllowMissing && outcome.missing_on_disk {
                            handle_missing_task(task, entry.task_id, access, reason);
                            continue;
                        }
                        task
                    }
                    Err(e) => {
                        restore_errors.push((entry.task_id, category_name(entry.category), e));
                        continue;
                    }
                };
                if skip_deleted(&task) {
                    continue;
                }
                prepared_task_callback(
                    self,
                    entry.task_id,
                    entry.category,
                    task.into_write_guard(),
                );
            }
        }

        // --- Phase 3: Wait for tasks being restored by other threads, then call callbacks ---
        // Process each waiting task individually: block until it is restored, then
        // immediately call the callback with the already-acquired write guard.
        if any_waiting {
            for entry in &tasks {
                if (!entry.wait_data && !entry.wait_meta) || entry.failed {
                    continue;
                }
                self.task_lock_counter.acquire();
                let (task, outcome) =
                    match self.restore_existing_task(entry.task_id, entry.category, access) {
                        Ok(restored) => restored,
                        Err(e) => {
                            restore_errors.push((entry.task_id, category_name(entry.category), e));
                            self.task_lock_counter.release();
                            continue;
                        }
                    };
                if outcome.missing_on_disk {
                    // Keep handing off the remaining tasks; report the failure at the end.
                    if access == TaskAccess::MustExist {
                        missing_tasks.push(entry.task_id);
                    }
                    handle_missing_task(task, entry.task_id, TaskAccess::AllowMissing, reason);
                    self.task_lock_counter.release();
                    continue;
                }
                self.task_lock_counter.release();
                if skip_deleted(&task) {
                    continue;
                }
                prepared_task_callback(
                    self,
                    entry.task_id,
                    entry.category,
                    task.into_write_guard(),
                );
            }
        }

        if let Some(&task_id) = missing_tasks.first() {
            panic_missing_task(task_id, reason);
        }
        if !restore_errors.is_empty() {
            // A database file that can't be read is reported on its own (it explains all of the
            // failures that it caused).
            if let Some(index) = restore_errors
                .iter()
                .position(|(_, _, e)| CacheFileUnreadable::find(e).is_some())
            {
                let (task_id, category, e) = restore_errors.swap_remove(index);
                self.backend().backing_storage.panic_on_read_error(
                    format_args!("Failed to restore {category} for task {task_id}"),
                    e,
                );
            }
            let msgs: Vec<String> = restore_errors
                .iter()
                .map(|(id, cat, e)| format!("Failed to restore {cat} for task {id}: {e:?}"))
                .collect();
            panic!("Restore failures:\n{}", msgs.join("\n"));
        }
    }
}

/// The error of one task whose batch restore of `category` failed with an error formatted as
/// `msg`. `anyhow::Error` isn't `Clone`, so each task of the batch gets its own copy of the
/// message. It's marked again as [`CacheFileUnreadable`] if the batch failed because the database
/// file `unreadable_file` couldn't be read, so that the restore panic still reports that.
fn batch_restore_error(
    category: TaskDataCategory,
    msg: &str,
    unreadable_file: Option<&str>,
) -> anyhow::Error {
    let error = anyhow::anyhow!("Batch {} restore failed: {msg}", category_name(category));
    match unreadable_file {
        Some(file_name) => anyhow::Error::new(CacheFileUnreadable::new(file_name, error)),
        None => error,
    }
}

/// A label for `category` in restore error messages.
fn category_name(category: TaskDataCategory) -> &'static str {
    match category {
        TaskDataCategory::Meta => "meta",
        TaskDataCategory::Data => "data",
        TaskDataCategory::All => "data and meta",
    }
}

/// Per-task state threaded through the phases of `prepare_tasks_with_callback`.
struct TaskRestoreEntry {
    task_id: TaskId,
    category: TaskDataCategory,
    /// Result of restoring the data category (set in Phase 1b, possibly concurrently by a batched
    /// read, and consumed in Phase 1c). The inner `Option` is `None` when the task was not present
    /// on disk.
    data_restore_result: OnceLock<Result<Option<TaskStorage>>>,
    /// Result of restoring the meta category (set in Phase 1b, possibly concurrently by a batched
    /// read, and consumed in Phase 1c). The inner `Option` is `None` when the task was not present
    /// on disk.
    meta_restore_result: OnceLock<Result<Option<TaskStorage>>>,
    /// Another thread claimed the data restore; we must wait in Phase 3.
    wait_data: bool,
    /// Another thread claimed the meta restore; we must wait in Phase 3.
    wait_meta: bool,
    /// Task type discovered during Phase 1c data restore (used to update task cache in Phase 2).
    task_type: Option<CachedTaskTypeArc>,
    /// This thread performed the restore for at least one category (set in Phase 1c).
    self_restored: bool,
    /// The task is missing or failed to restore (set in Phase 1c), so the later phases skip it.
    failed: bool,
}

impl TaskRestoreEntry {
    fn restore_result(
        &self,
        category: SpecificTaskDataCategory,
    ) -> &OnceLock<Result<Option<TaskStorage>>> {
        match category {
            SpecificTaskDataCategory::Data => &self.data_restore_result,
            SpecificTaskDataCategory::Meta => &self.meta_restore_result,
        }
    }

    fn restore_result_mut(
        &mut self,
        category: SpecificTaskDataCategory,
    ) -> &mut OnceLock<Result<Option<TaskStorage>>> {
        match category {
            SpecificTaskDataCategory::Data => &mut self.data_restore_result,
            SpecificTaskDataCategory::Meta => &mut self.meta_restore_result,
        }
    }
}

/// Outcome of [`ExecuteContext::restore_task`].
struct RestoreOutcome {
    /// A requested category was absent on disk; the task is invalid under MustExist/AllowMissing.
    missing_on_disk: bool,
}

/// Panics if a required task is missing from memory and disk; otherwise reports it as missing.
///
/// Under `AllowMissing` and `MustExist` the invalid entry is removed. No transient reference can be
/// held on it: those are only taken on tasks that exist, and a task that exists is never missing.
/// A thread still using the id re-creates an entry, finds the task missing itself, and discards it
/// in turn. `MustExist` then panics instead of returning a fabricated task.
///
/// `#[track_caller]` (like `panic_missing_task`) so the panic reports the `ctx.task(..)` call site
/// that held the stale id rather than this helper; release binaries rarely give usable backtraces.
#[track_caller]
fn handle_missing_task(
    task: TaskEntryGuard<'_>,
    task_id: TaskId,
    access: TaskAccess,
    reason: &str,
) {
    match access {
        TaskAccess::AllowMissing | TaskAccess::MustExist => {
            // A missing requested category invalidates the whole task, including one that had
            // its other category resident in memory.
            debug_assert_eq!(
                task.gc_transient_ref_count(),
                0,
                "task {task_id} is missing on disk but holds a transient reference"
            );
            task.discard();
            if access == TaskAccess::MustExist {
                panic_missing_task(task_id, reason);
            }
        }
        TaskAccess::MaybeCreate => unreachable!("a MaybeCreate open never checks existence"),
    }
}

#[cold]
#[track_caller]
fn panic_missing_task(task_id: TaskId, reason: &str) -> ! {
    panic!(
        "task {task_id} ({reason}, MustExist): task is missing in memory or persistent storage — \
         a stale reference to an already-collected or never-created task"
    )
}

#[cold]
#[track_caller]
fn panic_deleted_task(task_id: TaskId, access: TaskAccess) -> ! {
    panic!(
        "task {task_id} ({access:?}): task was collected by GC — a stale reference to a collected \
         task"
    )
}

/// The priority a task is scheduled with: an already computed task is a re-computation of a
/// (possibly deep) dependency, everything else starts at the initial priority.
fn schedule_priority(task: &TaskGuard<'_>, parent_priority: TaskPriority) -> TaskPriority {
    let priority = if task.has_output() {
        TaskPriority::invalidation(
            task.get_leaf_distance()
                .copied()
                .unwrap_or_default()
                .distance,
        )
    } else {
        TaskPriority::initial()
    };
    priority.in_parent(parent_priority)
}

/// Applies a restore I/O result to a task's in-memory state.
///
/// Clears the `*_restoring` flag for `category` unconditionally (success or error).
/// On success, merges `storage` into the task if not already marked restored, then sets
/// the restored flag. On error, returns the error so the caller can drop the task lock,
/// notify waiters, and panic.
fn apply_restore_result(
    task: &mut (impl DerefMut<Target = TaskStorage> + ?Sized),
    result: Result<Option<TaskStorage>>,
    category: SpecificTaskDataCategory,
) -> Result<()> {
    let task_category = TaskDataCategory::from(category);
    match result {
        // A task absent from disk applies as empty storage only for `MaybeCreate`; MustExist and
        // AllowMissing detect a missing key before calling this helper.
        Ok(storage) => {
            let storage = storage.unwrap_or_default();
            if task.flags.is_restored(task_category) {
                // Already restored by another path (e.g., initialize_new_task racing
                // with our I/O). Just clear the restoring bit so waiting threads
                // unblock; our result is redundant.
                task.flags.set_restoring(task_category, false);
                return Ok(());
            }
            task.restore_from(storage, category);
            task.flags.set_restored(task_category);
            task.flags.set_restoring(task_category, false);
            Ok(())
        }
        Err(e) => {
            task.flags.set_restoring(task_category, false);
            Err(e)
        }
    }
}

impl<'e> ExecuteContext<'e> {
    /// Creates a context that can be sent to another thread (e.g. a `scope_bounded` helper
    /// thread) to continue work on behalf of this context.
    ///
    /// The current task priority is resolved here, on the calling thread, because the task-local
    /// task state it is otherwise read from is not available on other threads. Without this,
    /// tasks scheduled from the child context would get a priority that depends on which thread
    /// the work happens to run on.
    pub fn child_context<'l>(&self) -> ChildExecuteContext<'l>
    where
        'e: 'l,
    {
        ChildExecuteContext {
            turbo_tasks: self.turbo_tasks,
            current_task_priority: self.get_current_task_priority(),
        }
    }

    /// Opens a task that must **already exist**, restoring the requested `category` if needed. A
    /// missing requested category in memory and on disk is a stale reference, so this panics
    /// rather than fabricate a blank. This is the common case; use
    /// [`Self::task_or_create`] only where the task may be getting materialized for
    /// the first time.
    ///
    /// A transient task (or any task, without backing storage) is restored from creation and never
    /// evicted, so one that is not restored exists nowhere. See `ExecuteContext::open_task`.
    #[track_caller]
    pub fn task(&mut self, task_id: TaskId, category: TaskDataCategory) -> TaskGuard<'e> {
        self.open_task(task_id, category, TaskAccess::MustExist)
            .expect("a MustExist open either yields a task or panics")
    }

    /// Opens a task that may legitimately be gone, returning `None` if it is.
    ///
    /// Gone covers a missing requested category as well as a soft-deleted task: the caller cannot
    /// tell those apart, since only the timing of the next eviction separates them.
    pub fn try_task(
        &mut self,
        task_id: TaskId,
        category: TaskDataCategory,
    ) -> Option<TaskGuard<'e>> {
        self.open_task(task_id, category, TaskAccess::AllowMissing)
    }

    /// Opens a task, materializing an in-memory storage entry for it if one is not resident yet
    /// (inserting a blank, then restoring `category` from disk if present). Use only where the
    /// task's storage may not be resident: the first connect of a freshly-minted child (threads can
    /// race to first-touch it).
    ///
    /// This creates *storage for* an already-minted `TaskId`; it does not mint one. Compare
    /// `TurboTasksBackend::get_or_create_task`, which takes a function and arguments and returns a
    /// `TaskId` (reusing one if the task is already cached).
    #[track_caller]
    pub fn task_or_create(&mut self, task_id: TaskId, category: TaskDataCategory) -> TaskGuard<'e> {
        self.open_task(task_id, category, TaskAccess::MaybeCreate)
            .expect("a MaybeCreate open always yields a task")
    }

    /// Prepares (as in fetches from persistent storage) a list of tasks.
    /// The iterator should not have duplicates, as this would cause over-fetching.
    ///
    /// Like [`Self::task`], a missing requested category makes the task invalid and panics.
    pub fn prepare_tasks(
        &mut self,
        task_ids: impl IntoIterator<Item = (TaskId, TaskDataCategory)>,
        reason: &'static str,
    ) {
        self.prepare_tasks_with_callback(task_ids, TaskAccess::MustExist, reason, |_, _, _, _| {});
    }

    /// Opens each task like [`Self::task`] (so every task must already exist), batching the reads
    /// from persistent storage.
    pub fn for_each_task(
        &mut self,
        task_ids: impl IntoIterator<Item = (TaskId, TaskDataCategory)>,
        reason: &'static str,
        func: impl FnMut(TaskGuard<'e>, &mut Self),
    ) {
        self.for_each_task_with_access(task_ids, TaskAccess::MustExist, reason, func);
    }

    /// Opens each task like [`Self::try_task`] with [`TaskDataCategory::All`], batching the reads
    /// from persistent storage. Tasks that `try_task` would not return (soft-deleted, or missing
    /// in memory and on disk) are skipped: `func` is not called for them. Persisted tasks that are
    /// not resident are restored and handed to `func`.
    ///
    /// Like [`Self::prepare_tasks`], the ids should not contain duplicates.
    pub fn for_each_try_task_all(
        &mut self,
        task_ids: impl IntoIterator<Item = TaskId>,
        reason: &'static str,
        func: impl FnMut(TaskGuard<'e>, &mut Self),
    ) {
        self.for_each_task_with_access(
            task_ids.into_iter().map(|id| (id, TaskDataCategory::All)),
            TaskAccess::AllowMissing,
            reason,
            func,
        );
    }

    fn for_each_task_with_access(
        &mut self,
        task_ids: impl IntoIterator<Item = (TaskId, TaskDataCategory)>,
        access: TaskAccess,
        reason: &'static str,
        mut func: impl FnMut(TaskGuard<'e>, &mut Self),
    ) {
        let task_lock_counter = self.task_lock_counter.clone();
        self.prepare_tasks_with_callback(
            task_ids,
            access,
            reason,
            |this, task_id, category, task| {
                // prepare_tasks_with_callback releases the counter before calling this callback,
                // so the counter is 0 here. Acquire for the TaskGuard that will release on
                // Drop.
                task_lock_counter.acquire();

                let guard = TaskGuard::new(task, task_id, category, task_lock_counter.clone());
                func(guard, this);
            },
        );
    }

    pub fn for_each_task_meta(
        &mut self,
        task_ids: impl IntoIterator<Item = TaskId>,
        reason: &'static str,
        func: impl FnMut(TaskGuard<'e>, &mut Self),
    ) {
        self.for_each_task(
            task_ids.into_iter().map(|id| (id, TaskDataCategory::Meta)),
            reason,
            func,
        )
    }

    pub fn for_each_task_all(
        &mut self,
        task_ids: impl IntoIterator<Item = TaskId>,
        reason: &'static str,
        func: impl FnMut(TaskGuard<'e>, &mut Self),
    ) {
        self.for_each_task(
            task_ids.into_iter().map(|id| (id, TaskDataCategory::All)),
            reason,
            func,
        )
    }

    /// Like [`Self::task_pair`], when the first task is already locked: returns `task` together
    /// with `task_id2`, without unlocking `task` when possible.
    ///
    /// `task_id2` is only try-locked while `task` stays locked, so this can't deadlock with a
    /// thread that holds `task_id2` and waits for `task`. When that doesn't succeed right away (the
    /// shard of `task_id2` is locked, or is the shard of `task`; `task_id2` isn't resident, or
    /// isn't restored for `category`), or `task` isn't restored for `category`, `task` is unlocked
    /// and this falls back to [`Self::task_pair`]. So, like with dropping `task` and calling
    /// [`Self::task_pair`], callers can't rely on what they read from `task` before.
    #[track_caller]
    pub fn task_pair_upgrade(
        &mut self,
        task: TaskGuard<'e>,
        task_id2: TaskId,
        category: TaskDataCategory,
    ) -> (TaskGuard<'e>, TaskGuard<'e>) {
        // Just handle the common happy path, delegating difficult cases back to `task_pair``
        if task.task.flags.is_restored(category)
            && let Some(task2) = self.backend().storage.try_access_mut(task_id2)
            && task2.flags.is_restored(category)
        {
            self.task_lock_counter.acquire_second();
            #[cfg(debug_assertions)]
            let task = {
                let mut task = task;
                task.category = category;
                task
            };
            let task2 = TaskGuard::new(task2, task_id2, category, self.task_lock_counter.clone());
            return (task, task2);
        }
        let task_id = task.id();
        drop(task);
        self.task_pair(task_id, task_id2, category)
    }

    /// Opens two tasks that must **already exist** under a single lock acquisition (to atomically
    /// read/mutate an edge between them). Both ids are opened `MustExist` — an edge only exists
    /// between already-materialized tasks.
    #[track_caller]
    pub fn task_pair(
        &mut self,
        task_id1: TaskId,
        task_id2: TaskId,
        category: TaskDataCategory,
    ) -> (TaskGuard<'e>, TaskGuard<'e>) {
        self.task_lock_counter.acquire_multiple(2);

        // `task_pair` is always a `MustExist` open (both endpoints of an existing edge). Each task
        // is restored on its own with the pair lock dropped, then the pair is re-locked; if
        // eviction cleared a category in between, the loop restores it again.
        let ids = [task_id1, task_id2];
        let (task1, task2) = loop {
            let (task1, task2) = self.backend().storage.access_pair_mut(task_id1, task_id2);
            let restored = [
                task1.flags.is_restored(category),
                task2.flags.is_restored(category),
            ];
            if restored == [true, true] {
                break (task1, task2);
            }
            drop(task1);
            drop(task2);

            for (task_id, restored) in ids.into_iter().zip(restored) {
                if restored {
                    continue;
                }
                let task = self.backend().storage.access_entry_mut(task_id);
                if !self.can_restore(task_id) {
                    // Discard the entry the pair lookup created for it before panicking.
                    handle_missing_task(task, task_id, TaskAccess::MustExist, "task_pair");
                    unreachable!("MustExist must panic after discarding a missing task");
                }
                let (task, outcome) = self
                    .restore_task(task_id, category, task, TaskAccess::MustExist)
                    .unwrap_or_else(|e| {
                        self.backend().backing_storage.panic_on_read_error(
                            format_args!("Failed to restore {category:?} for task {task_id}"),
                            e,
                        )
                    });
                // Decide under the guard that may hold an empty read.
                if outcome.missing_on_disk {
                    handle_missing_task(task, task_id, TaskAccess::MustExist, "task_pair");
                    unreachable!("MustExist must panic after discarding a missing task");
                }
                drop(task);
            }
        };

        (
            TaskGuard::new(task1, task_id1, category, self.task_lock_counter.clone()),
            TaskGuard::new(task2, task_id2, category, self.task_lock_counter.clone()),
        )
    }

    pub fn schedule_task(&self, task: &TaskGuard<'e>, parent_priority: TaskPriority) {
        let priority = schedule_priority(task, parent_priority);
        self.turbo_tasks.schedule(task.id(), priority);
    }

    /// Returns the priority [`ExecuteContext::schedule_task`] would schedule `task` with, so the
    /// scheduling can be deferred and batched with [`ExecuteContext::schedule_tasks`].
    pub fn schedule_task_priority(
        &self,
        task: &TaskGuard<'e>,
        parent_priority: TaskPriority,
    ) -> TaskPriority {
        schedule_priority(task, parent_priority)
    }

    /// Schedules all `tasks` (with priorities from [`ExecuteContext::schedule_task_priority`]) as
    /// one batch, which is cheaper for the scheduler than scheduling them one by one.
    pub fn schedule_tasks(&self, tasks: &[(TaskId, TaskPriority)]) {
        self.turbo_tasks.schedule_many(tasks);
    }

    pub fn get_current_task_priority(&self) -> TaskPriority {
        self.current_task_priority
            .unwrap_or_else(|| self.turbo_tasks.get_current_task_priority())
    }

    /// Record `task` as a GC candidate **if it is in fact collectible**.
    ///
    /// Call this wherever an operation removes the last reference of some kind to a task. This may
    /// be a transition to collectibility.
    ///
    /// Only effective in a GC context.
    pub fn note_maybe_collectible(&mut self, task: &TaskGuard<'_>) {
        if let Some(collector) = self.gc_collectible
            && task.is_gc_collectible()
        {
            collector(task.id());
        }
    }
    pub fn should_track_dependencies(&self) -> bool {
        self.backend().should_track_dependencies()
    }

    pub fn should_track_activeness(&self) -> bool {
        self.backend().should_track_activeness()
    }

    pub fn turbo_tasks(&self) -> Arc<dyn TurboTasksCallApi> {
        self.turbo_tasks.pin()
    }

    /// Look up a TaskId from the backing storage for a given task type.
    ///
    /// Uses hash-based lookup which may return multiple candidates due to hash collisions,
    /// then verifies each candidate by comparing the stored `persistent_task_type`.
    /// Returns `Some((task_id, task_type))` if a matching task is found, where `task_type` is
    /// the existing `CachedTaskTypeArc` from storage (avoiding a duplicate
    /// allocation).
    ///
    /// Accepts exploded components so the caller does not need to box the argument before calling.
    pub fn task_by_type(
        &mut self,
        native_fn: &'static NativeFunction,
        this: Option<RawVc>,
        arg: &dyn DynTaskInputs,
    ) -> Option<(TaskId, CachedTaskTypeArc)> {
        if !self.backend().should_restore() {
            return None;
        }

        // Get candidates from backing storage (hash-based lookup may return multiple)
        let candidates = self
            .backend()
            .backing_storage
            .lookup_task_candidates(native_fn, this, arg)
            .unwrap_or_else(|e| {
                self.backend()
                    .backing_storage
                    .panic_on_read_error("Failed to lookup task ids", e)
            });

        // Verify each candidate by comparing the stored persistent_task_type.
        // Only rarely is there more than one candidate, so no need for parallelization.
        for candidate_id in candidates {
            // During a snapshotting it is possible to read a taskid for a deleted task.  Use
            // try_task to handle that.  the deleted task must still be in memory and is about to be
            // tombstoned.  Resolve the race by just treating it as absent here.

            let Some(task) = self.try_task(candidate_id, TaskDataCategory::Data) else {
                continue;
            };
            if let Some(stored_type) = task.get_persistent_task_type()
                && stored_type.eq_components(native_fn, this, arg)
            {
                return Some((candidate_id, stored_type.clone()));
            }
        }
        None
    }

    pub fn debug_get_task_description(&self, task_id: TaskId) -> String {
        self.backend().debug_get_task_description(task_id)
    }
}

/// A factory for an [`ExecuteContext`] used on another thread, created by
/// [`ExecuteContext::child_context`].
#[derive(Clone, Copy)]
pub struct ChildExecuteContext<'e> {
    turbo_tasks: &'e TurboTasks<TurboTasksBackend>,
    /// The priority of the task that created this context, resolved on its thread (see
    /// [`ExecuteContext::child_context`]).
    current_task_priority: TaskPriority,
}

impl<'e> ChildExecuteContext<'e> {
    pub fn create(self) -> ExecuteContext<'e> {
        ExecuteContext {
            turbo_tasks: self.turbo_tasks,
            gc_collectible: None,
            _operation_guard: None,
            // A child context runs inside its parent's execution, which the foreground drain
            // already waits for, so it needs no shutdown guard of its own.
            _shutdown_guard: None,
            task_lock_counter: TaskLockCounter::new(),
            current_task_priority: Some(self.current_task_priority),
        }
    }
}

/// Borrowed reference to a task's type (a cached function call or a transient root/once task).
pub enum TaskTypeRef<'l> {
    Cached(&'l CachedTaskTypeArc),
    Transient(&'l Arc<TransientTask>),
}

impl TaskTypeRef<'_> {
    pub fn to_owned(&self) -> TaskType {
        match self {
            TaskTypeRef::Cached(ty) => TaskType::Cached((*ty).clone()),
            TaskTypeRef::Transient(ty) => TaskType::Transient(Arc::clone(ty)),
        }
    }
}

impl Display for TaskTypeRef<'_> {
    fn fmt(&self, f: &mut Formatter<'_>) -> std::fmt::Result {
        match self {
            TaskTypeRef::Cached(ty) => write!(f, "{}", ty),
            TaskTypeRef::Transient(ty) => write!(f, "{}", ty),
        }
    }
}

/// Owned variant of [`TaskTypeRef`].
#[derive(Debug)]
pub enum TaskType {
    Cached(CachedTaskTypeArc),
    Transient(Arc<TransientTask>),
}

impl Display for TaskType {
    fn fmt(&self, f: &mut Formatter<'_>) -> std::fmt::Result {
        match self {
            TaskType::Cached(ty) => write!(f, "{}", ty),
            TaskType::Transient(ty) => write!(f, "{}", ty),
        }
    }
}

/// Access to a single locked task's storage within an operation.
///
/// Holds the task's [`StorageWriteGuard`] and provides methods for reading and writing the task's
/// state. Modifications of persisted fields are tracked so the task is included in the next
/// snapshot.
pub struct TaskGuard<'a> {
    task_id: TaskId,
    task: StorageWriteGuard<'a>,
    // None means no categories are accessible other than transient data.
    #[cfg(debug_assertions)]
    category: TaskDataCategory,
    task_lock_counter: TaskLockCounter,
}

impl Drop for TaskGuard<'_> {
    fn drop(&mut self) {
        self.task_lock_counter.release();
    }
}

impl Debug for TaskGuard<'_> {
    fn fmt(&self, f: &mut Formatter<'_>) -> std::fmt::Result {
        let mut d = f.debug_struct("TaskGuard");
        d.field("task_id", &self.task_id);
        d.field("storage", &*self.task);
        d.finish()
    }
}

impl<'a> TaskGuard<'a> {
    fn new(
        task: StorageWriteGuard<'a>,
        task_id: TaskId,
        #[allow(unused_variables)] category: TaskDataCategory,
        task_lock_counter: TaskLockCounter,
    ) -> Self {
        Self {
            task,
            task_id,
            #[cfg(debug_assertions)]
            category,
            task_lock_counter,
        }
    }

    /// Asserts this task has not been GC-collected.
    #[track_caller]
    #[inline]
    pub fn assert_not_deleted(&self, operation: &str) {
        debug_assert!(
            // Small hack to work around check_access. Technically a 'deleted' flag is never
            // persisted so it cannot be recovered either.
            !self.task.flags.deleted(),
            "{operation} on GC-deleted task {} — a stale reference to a collected task",
            self.id()
        );
    }

    // ============ Aggregated Container Count (scalar) APIs ============
    // These are for the scalar total count fields, not the CounterMap per-task fields.

    /// Update the aggregated dirty container count (the scalar total count field) by the given
    /// delta and return the new value.
    pub fn update_and_get_aggregated_dirty_container_count(&mut self, delta: i32) -> i32 {
        let current = self
            .get_aggregated_dirty_container_count()
            .copied()
            .unwrap_or(0);
        let new_value = current + delta;
        if new_value == 0 {
            self.take_aggregated_dirty_container_count();
        } else {
            self.set_aggregated_dirty_container_count(new_value);
        }
        new_value
    }

    /// Update the aggregated current session clean container count (the scalar total count field)
    /// by the given delta and return the new value.
    pub fn update_and_get_aggregated_current_session_clean_container_count(
        &mut self,
        delta: i32,
    ) -> i32 {
        let current = self
            .get_aggregated_current_session_clean_container_count()
            .copied()
            .unwrap_or(0);
        let new_value = current + delta;
        if new_value == 0 {
            self.take_aggregated_current_session_clean_container_count();
        } else {
            self.set_aggregated_current_session_clean_container_count(new_value);
        }
        new_value
    }

    /// Adjust the count of persistent parents referencing this task by `delta`
    ///
    /// Panics on underflow/overflow
    pub fn update_and_get_parent_count(&mut self, delta: i32) -> u32 {
        let current = self.get_parent_count().copied().unwrap_or(0);
        let new_value = current
            .checked_add_signed(delta)
            .expect("parent_count underflow: decremented below the number of persistent parents");
        self.set_parent_count(new_value);
        new_value
    }

    /// Adds a keyed cell dependent, to `cell_dependents_provisional` for a
    /// [`CellKeyKind::Provisional`] key and to `cell_dependents_keyed` otherwise. The caller
    /// guarantees it is new (a reverse edge is only added when its forward edge is new), so it is
    /// pushed.
    ///
    /// [`CellKeyKind::Provisional`]: turbo_tasks::CellKeyKind::Provisional
    pub fn add_keyed_cell_dependent(&mut self, dependent: (CellRef, CellKey)) {
        if dependent.1.is_provisional() {
            let _ = self.add_cell_dependents_provisional(dependent);
        } else {
            self.push_cell_dependents_keyed(dependent);
        }
    }

    /// Removes a keyed cell dependent, see [`Self::add_keyed_cell_dependent`].
    pub fn remove_keyed_cell_dependent(&mut self, dependent: &(CellRef, CellKey)) -> bool {
        if dependent.1.is_provisional() {
            self.remove_cell_dependents_provisional(dependent)
        } else {
            self.remove_cell_dependents_keyed(dependent)
        }
    }

    /// Whether the task has a keyed cell dependent, see [`Self::add_keyed_cell_dependent`].
    #[cfg(test)]
    pub fn has_keyed_cell_dependent(&self, dependent: &(CellRef, CellKey)) -> bool {
        if dependent.1.is_provisional() {
            self.cell_dependents_provisional_contains(dependent)
        } else {
            self.cell_dependents_keyed_contains(dependent)
        }
    }

    /// All keyed cell dependents, provisional or not.
    pub fn iter_keyed_cell_dependents(&self) -> impl Iterator<Item = (CellRef, CellKey)> + '_ {
        self.iter_cell_dependents_keyed()
            .chain(self.iter_cell_dependents_provisional())
    }

    /// Like [`Self::update_and_get_parent_count`], but for the transient (session-only) parent
    /// reference count
    /// Panics on underflow/overflow.
    pub fn update_and_get_transient_ref_count(&mut self, delta: i32) -> u32 {
        let current = self.get_transient_ref_count().copied().unwrap_or(0);
        let new_value = current
            .checked_add_signed(delta)
            .expect("transient_ref_count underflow");
        self.set_transient_ref_count(new_value);
        new_value
    }

    /// Whether a GC pass may collect this task: nothing references it.
    pub fn is_gc_collectible(&self) -> bool {
        self.check_access(SpecificTaskDataCategory::Meta);
        self.typed().gc_collectible()
    }

    pub fn is_dirty(&self) -> Option<TaskPriority> {
        self.get_dirty().and_then(|dirtyness| match dirtyness {
            Dirtyness::Dirty {
                parent_priority, ..
            } => Some(*parent_priority),
            Dirtyness::SessionDependent => {
                if !self.current_session_clean() {
                    Some(TaskPriority::leaf())
                } else {
                    None
                }
            }
        })
    }
    /// Returns (is_dirty, is_clean_in_current_session)
    pub fn dirty_state(&self) -> (bool, bool) {
        match self.get_dirty() {
            None => (false, false),
            Some(Dirtyness::Dirty { .. }) => (true, false),
            Some(Dirtyness::SessionDependent) => (true, self.current_session_clean()),
        }
    }
    /// Update the task's dirty state to `new_dirtyness`, applying the change to stored fields,
    /// computing the aggregated propagation update, and firing the `all_clean_event` if the task
    /// transitioned to clean.
    ///
    /// Returns an optional `AggregationUpdateJob` that the caller must run via
    /// `AggregationUpdateQueue::run` to propagate the change to aggregating ancestors.
    pub fn update_dirty_state(
        &mut self,
        new_dirtyness: Option<Dirtyness>,
    ) -> Option<AggregationUpdateJob> {
        let task_id = self.id();
        let old_dirtyness = self.get_dirty().cloned();
        let (old_self_dirty, old_current_session_self_clean) = self.dirty_state();
        let (new_self_dirty, new_current_session_self_clean) = match new_dirtyness {
            None => (false, false),
            Some(Dirtyness::Dirty { .. }) => (true, false),
            Some(Dirtyness::SessionDependent) => (true, true),
        };
        if old_dirtyness != new_dirtyness {
            if let Some(value) = new_dirtyness {
                self.set_dirty(value);
            } else {
                self.take_dirty();
            }
        }
        if old_current_session_self_clean != new_current_session_self_clean {
            self.set_current_session_clean(new_current_session_self_clean);
        }
        if old_self_dirty == new_self_dirty
            && old_current_session_self_clean == new_current_session_self_clean
        {
            return None;
        }
        let dirty_container_count = self
            .get_aggregated_dirty_container_count()
            .cloned()
            .unwrap_or_default();
        let current_session_clean_container_count = self
            .get_aggregated_current_session_clean_container_count()
            .copied()
            .unwrap_or_default();
        let result = ComputeDirtyAndCleanUpdate {
            old_dirty_container_count: dirty_container_count,
            new_dirty_container_count: dirty_container_count,
            old_current_session_clean_container_count: current_session_clean_container_count,
            new_current_session_clean_container_count: current_session_clean_container_count,
            old_self_dirty,
            new_self_dirty,
            old_current_session_self_clean,
            new_current_session_self_clean,
        }
        .compute();
        // Fire the all_clean_event if the task transitioned to clean
        if result.dirty_count_update - result.current_session_clean_update < 0
            && let Some(activeness_state) = self.get_activeness_state_mut()
        {
            activeness_state.all_clean_event.notify(usize::MAX);
            activeness_state.unset_active_until_clean();
            if activeness_state.is_empty() {
                self.take_activeness_state();
            }
        }
        result
            .aggregated_update(task_id)
            .and_then(|mut aggregated_update| {
                // Becoming clean sends the pending collectible changes.
                stage_outgoing_collectibles(self, &mut aggregated_update);
                AggregationUpdateJob::data_update(self, aggregated_update)
            })
    }
    pub fn dirty_containers(&self) -> impl Iterator<Item = TaskId> {
        self.dirty_containers_with_count()
            .map(|(task_id, _)| task_id)
    }
    pub fn dirty_containers_with_count(&self) -> impl Iterator<Item = (TaskId, i32)> + '_ {
        let dirty_map = self.aggregated_dirty_containers();
        let clean_map = self.aggregated_current_session_clean_containers();
        dirty_map.into_iter().flat_map(move |map| {
            map.iter().filter_map(move |(&task_id, &count)| {
                if count > 0 {
                    let clean_count = clean_map
                        .and_then(|m| m.get(&task_id))
                        .copied()
                        .unwrap_or_default();
                    if count > clean_count {
                        return Some((task_id, count));
                    }
                }
                None
            })
        })
    }

    pub fn has_dirty_containers(&self) -> bool {
        let dirty_count = self
            .get_aggregated_dirty_container_count()
            .copied()
            .unwrap_or_default();
        if dirty_count <= 0 {
            return false;
        }
        let clean_count = self
            .get_aggregated_current_session_clean_container_count()
            .copied()
            .unwrap_or_default();
        dirty_count > clean_count
    }
    /// Insert cell data, returning the old value if present.
    pub fn insert_cell_data(
        &mut self,
        cell: CellId,
        value: SharedReference,
        persistence: &ValueTypePersistence,
    ) -> Option<SharedReference> {
        // We implement this here instead of in the generated code to optimize how mutations are
        // tracked
        self.check_access(SpecificTaskDataCategory::Data);
        if matches!(persistence, ValueTypePersistence::Persistable(..))
            && !self.typed().skip_cell_serialization()
        {
            // Unconditional track when persisted: an insert always changes the data snapshot
            // (a fresh cell, or a replaced value). No no-op to undo.
            let _ = self.track_modification(SpecificTaskDataCategory::Data, "cell_data");
        }
        self.typed_mut().cell_data_mut().insert(cell, value)
    }

    pub fn take_cell_data(&mut self) -> Option<CellData> {
        self.check_access(SpecificTaskDataCategory::Data);
        let undoable = self.track_modification(SpecificTaskDataCategory::Data, "cell_data");
        let prev = self.typed_mut().take_cell_data();
        if prev.is_none() {
            // very unlikely
            self.undo_track_modification(undoable);
        }
        prev
    }
    /// Remove cell data, returning the old value if present.
    pub fn remove_cell_data(
        &mut self,
        cell: &CellId,
        persistence: &ValueTypePersistence,
    ) -> Option<SharedReference> {
        self.check_access(SpecificTaskDataCategory::Data);
        // Track only when a persisted entry is actually removed (Skip/HashOnly cells and cells of
        // `skip_cell_serialization` tasks contribute nothing to the data snapshot). Track BEFORE
        // mutating (snapshot mode clones pre-mutation state), then undo if the entry turned out
        // not to be present — avoiding a redundant `cell_data_contains` probe.
        let outcome = if matches!(persistence, ValueTypePersistence::Persistable(..))
            && !self.typed().skip_cell_serialization()
        {
            self.track_modification(SpecificTaskDataCategory::Data, "cell_data")
        } else {
            TrackOutcome::NoChange
        };
        let old = self.typed_mut().cell_data_mut().remove(cell);
        if old.is_none() {
            self.undo_track_modification(outcome);
        }
        old
    }

    /// Add new cell data. Panics if the cell already had a value. See
    /// [`insert_cell_data`](Self::insert_cell_data) for the tracking rationale.
    pub fn add_cell_data(
        &mut self,
        cell: CellId,
        value: SharedReference,
        persistence: &ValueTypePersistence,
    ) {
        let old = self.insert_cell_data(cell, value, persistence);
        assert!(old.is_none(), "Cell data already exists for {cell:?}");
    }

    /// Add a scheduled task item. Returns true if the task was successfully added (wasn't already
    /// present).
    #[must_use]
    pub fn add_scheduled(
        &mut self,
        reason: TaskExecutionReason,
        description: EventDescription,
    ) -> bool {
        if self.has_in_progress() {
            false
        } else {
            self.set_in_progress(InProgressState::new_scheduled(reason, description));
            true
        }
    }

    /// Insert an outdated collectible with count. Returns true if it was newly inserted.
    #[must_use]
    pub fn insert_outdated_collectible(&mut self, collectible: CollectibleRef, value: i32) -> bool {
        // Check if already exists
        if self.get_outdated_collectibles(&collectible).is_some() {
            return false;
        }
        // Insert new entry
        self.add_outdated_collectibles(collectible, value);
        true
    }
    pub fn get_task_type(&self) -> TaskTypeRef<'_> {
        if let Some(task_type) = self.get_persistent_task_type() {
            TaskTypeRef::Cached(task_type)
        } else if let Some(task_type) = self.get_transient_task_type() {
            TaskTypeRef::Transient(task_type)
        } else {
            panic!("Every task must have a task type {self:#?}");
        }
    }

    /// A description of this task for diagnostics: `"<id> <task type>"`.
    ///
    /// Is intentionally tolerant of non-resident data.
    pub fn get_task_desc_fn(&self) -> impl Fn() -> String + Send + Sync + 'static {
        // Bypass `check_access`!!
        // Generally it is a bad idea since accessing a `Data` field like get_persistence_task_type
        // without opening the task that way is bug But this is for diagnostics and
        // debugging purposes only so we can cheat.
        let task_type = self
            .typed()
            .get_persistent_task_type()
            .map(|task_type| TaskTypeRef::Cached(task_type).to_owned())
            .or_else(|| {
                self.typed()
                    .get_transient_task_type()
                    .map(|task_type| TaskTypeRef::Transient(task_type).to_owned())
            });

        let task_id = self.id();
        move || match &task_type {
            Some(task_type) => format!("{task_id:?} {task_type}"),
            None => format!("{task_id:?} task-type-not-available"),
        }
    }
    // Requires the task to have been opened with Data access
    pub fn get_task_description(&self) -> String {
        let task_type = self.get_task_type().to_owned();
        let task_id = self.id();
        format!("{task_id:?} {task_type}")
    }

    #[cfg(feature = "trace_task_dirty")]
    pub fn get_task_name(&self) -> String {
        let task_type = self.get_task_type().to_owned();
        format!("{task_type}")
    }

    /// Verify that the task guard restored the correct category
    /// before accessing the data.
    #[inline]
    #[track_caller]
    fn check_access(&self, category: SpecificTaskDataCategory) {
        match category {
            SpecificTaskDataCategory::Data => {
                #[cfg(debug_assertions)]
                debug_assert!(
                    matches!(
                        self.category,
                        TaskDataCategory::Data | TaskDataCategory::All
                    ),
                    "To read data of {:?} the task need to be accessed with this category (It's \
                     accessed with {:?})",
                    category,
                    self.category
                );
            }
            SpecificTaskDataCategory::Meta => {
                #[cfg(debug_assertions)]
                debug_assert!(
                    matches!(
                        self.category,
                        TaskDataCategory::Meta | TaskDataCategory::All
                    ),
                    "To read data of {:?} the task need to be accessed with this category (It's \
                     accessed with {:?})",
                    category,
                    self.category
                );
            }
        }
    }

    pub fn id(&self) -> TaskId {
        self.task_id
    }

    /// Determine which tasks to prefetch for a task.
    /// Only returns Some once per task.
    /// It returns a set of tasks and which info is needed.
    pub fn prefetch(&mut self) -> Option<FxIndexMap<TaskId, TaskDataCategory>> {
        if self.task.flags.prefetched() {
            return None;
        }
        self.task.flags.set_prefetched(true);
        let map = self
            .iter_output_dependencies()
            .map(|target| (target, TaskDataCategory::Meta))
            .chain(
                self.iter_cell_dependencies()
                    .map(|r| (r.task, TaskDataCategory::All)),
            )
            .chain(
                self.iter_cell_dependencies_keyed()
                    .map(|(r, _)| (r.task, TaskDataCategory::All)),
            )
            .chain(
                self.iter_collectibles_dependencies()
                    .map(|target| (target.task, TaskDataCategory::All)),
            )
            .chain(
                self.iter_children()
                    .map(|task| (task, TaskDataCategory::All)),
            )
            .collect::<FxIndexMap<_, _>>();
        (map.len() > 1).then_some(map)
    }

    /// Determine which tasks to prefetch before garbage collection tears down this task's edges,
    /// with the categories that teardown and the GC cascade open them with: cell and output
    /// dependency targets need `Data`, collectibles dependency targets need `Meta`, and children
    /// need `All` (their parent count is adjusted, and unreferenced children are collected).
    ///
    /// Returns `None` when [`Self::prefetch`] already ran for this task (its dependencies were
    /// restored when it executed) or when there is at most one target. Unlike [`Self::prefetch`]
    /// it doesn't mark the task as prefetched, so a task that turns out not to be collectible
    /// still gets its execution prefetch.
    pub fn gc_prefetch(&self) -> Option<FxIndexMap<TaskId, TaskDataCategory>> {
        if self.task.flags.prefetched() {
            return None;
        }
        let mut map = FxIndexMap::default();
        let mut add = |task_id: TaskId, category: TaskDataCategory| {
            map.entry(task_id)
                .and_modify(|existing: &mut TaskDataCategory| {
                    if *existing != category {
                        *existing = TaskDataCategory::All;
                    }
                })
                .or_insert(category);
        };
        for target in self.iter_output_dependencies() {
            add(target, TaskDataCategory::Data);
        }
        for r in self.iter_cell_dependencies() {
            add(r.task, TaskDataCategory::Data);
        }
        for (r, _) in self.iter_cell_dependencies_keyed() {
            add(r.task, TaskDataCategory::Data);
        }
        for target in self.iter_collectibles_dependencies() {
            add(target.task, TaskDataCategory::Meta);
        }
        for child in self.iter_children() {
            add(child, TaskDataCategory::All);
        }
        (map.len() > 1).then_some(map)
    }
}

impl TaskStorageAccessors for TaskGuard<'_> {
    fn typed(&self) -> &TaskStorage {
        &self.task
    }

    fn typed_mut(&mut self) -> &mut TaskStorage {
        &mut self.task
    }

    #[inline(always)]
    fn track_modification(
        &mut self,
        category: SpecificTaskDataCategory,
        name: &str,
    ) -> TrackOutcome {
        if self.task_id.is_transient() {
            // Transient tasks are never persisted, so there is nothing to track or undo.
            TrackOutcome::NoChange
        } else {
            // Marking a category as modified persists it on the next snapshot, so the guard must
            // have been acquired with (i.e. restored) that category.
            self.check_access(category);
            self.task.track_modification(category, name)
        }
    }

    #[inline(always)]
    fn undo_track_modification(&mut self, outcome: TrackOutcome) {
        // Transient tasks return `NoChange` above, so undo is harmlessly a no-op for them.
        self.task.undo_track_modification(outcome);
    }

    #[track_caller]
    fn check_access(&self, category: SpecificTaskDataCategory) {
        self.check_access(category);
    }
}

pub use self::{
    aggregation_update::{
        AggregatedDataUpdate, AggregationUpdateJob, CollectiblesUpdateVec, get_aggregation_number,
        get_uppers, is_aggregating_node, is_root_node, stage_outgoing_collectibles,
    },
    cleanup_old_edges::{
        OutdatedEdge, capture_all_edges, cleanup_old_edges, cleanup_old_edges_deletions_only,
    },
    connect_child::connect_child,
    connect_children::connect_children,
    invalidate::{
        TasksToSchedule, invalidate, invalidate_without_scheduling,
        make_task_dirty_without_scheduling,
    },
    leaf_distance_update::{LeafDistanceUpdateQueue, compute_leaf_distance_update},
    prepare_new_children::prepare_new_children,
    update_cell::update_cell,
    update_collectible::UpdateCollectibleOperation,
};

#[cfg(test)]
mod must_exist_tests {
    use turbo_tasks::{TRANSIENT_TASK_BIT, TaskId, TurboTasks};

    use super::*;
    use crate::{
        backend::{BackendOptions, StorageMode},
        noop_backing_storage,
    };

    fn persistent(id: u32) -> TaskId {
        TaskId::new(id).unwrap()
    }

    fn backend() -> Arc<TurboTasks<TurboTasksBackend>> {
        TurboTasks::new(TurboTasksBackend::new(
            BackendOptions {
                storage_mode: Some(StorageMode::ReadOnly),
                num_workers: Some(1),
                small_preallocation: true,
                ..Default::default()
            },
            noop_backing_storage(),
        ))
    }

    fn resident(tt: &TurboTasks<TurboTasksBackend>, id: TaskId, category: TaskDataCategory) {
        tt.backend()
            .storage
            .access_mut(id)
            .flags
            .set_restored(category);
    }

    /// Upgrading a held task to a pair works for tasks in the same shard (which relocks both) and
    /// in different shards (which keeps the held lock), and both guards write to the right tasks.
    #[tokio::test(flavor = "multi_thread")]
    async fn task_pair_upgrade_returns_both_tasks() {
        let tt = backend();
        const TASKS: u32 = 256;
        for id in 1..=TASKS {
            resident(&tt, persistent(id), TaskDataCategory::All);
        }
        let mut ctx = ExecuteContext::new(&tt);
        for id in 2..=TASKS {
            let held = ctx.task(persistent(1), TaskDataCategory::Meta);
            let (mut first, mut second) =
                ctx.task_pair_upgrade(held, persistent(id), TaskDataCategory::All);
            assert_eq!(first.id(), persistent(1));
            assert_eq!(second.id(), persistent(id));
            first.update_and_get_transient_ref_count(1);
            second.update_and_get_transient_ref_count(1);
        }
        drop(ctx);
        let storage = &tt.backend().storage;
        assert_eq!(
            storage.with_task(persistent(1), |t| t.gc_transient_ref_count()),
            Some(TASKS - 1)
        );
        for id in 2..=TASKS {
            assert_eq!(
                storage.with_task(persistent(id), |t| t.gc_transient_ref_count()),
                Some(1)
            );
        }
    }

    /// When the second task isn't resident, the upgrade falls back to `task_pair`, which keeps its
    /// existence contract.
    #[tokio::test(flavor = "multi_thread")]
    #[should_panic(expected = "task_pair, MustExist")]
    async fn task_pair_upgrade_rejects_a_missing_second_task() {
        let tt = backend();
        let present = persistent(1);
        resident(&tt, present, TaskDataCategory::All);
        let mut ctx = ExecuteContext::new(&tt);
        let held = ctx.task(present, TaskDataCategory::All);
        let _ = ctx.task_pair_upgrade(
            held,
            TaskId::new(TRANSIENT_TASK_BIT | 2).unwrap(),
            TaskDataCategory::All,
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    #[should_panic(expected = "task_pair, MustExist")]
    async fn task_pair_rejects_missing_transient_endpoint() {
        let tt = backend();
        let present = persistent(1);
        resident(&tt, present, TaskDataCategory::All);
        let mut ctx = ExecuteContext::new(&tt);
        let _ = ctx.task_pair(
            TaskId::new(TRANSIENT_TASK_BIT | 2).unwrap(),
            present,
            TaskDataCategory::All,
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    #[should_panic(expected = "prepare transient, MustExist")]
    async fn prepare_tasks_rejects_missing_transient() {
        let tt = backend();
        let mut ctx = ExecuteContext::new(&tt);
        ctx.prepare_tasks(
            [(
                TaskId::new(TRANSIENT_TASK_BIT | 1).unwrap(),
                TaskDataCategory::Meta,
            )],
            "prepare transient",
        );
    }

    /// Runs `f`, which must panic on a missing task, and returns the panic message. Task panics
    /// are usually caught, so the tests below check what the panic leaves behind. Tests using this
    /// are ignored on wasm, whose std is built `panic=abort`.
    fn catch_missing_task_panic(f: impl FnOnce()) -> String {
        let err = std::panic::catch_unwind(std::panic::AssertUnwindSafe(f))
            .expect_err("opening a missing task must panic");
        err.downcast_ref::<String>()
            .cloned()
            .or_else(|| err.downcast_ref::<&str>().map(|s| s.to_string()))
            .unwrap_or_default()
    }

    /// No pin on the present task, and no entry left for the missing one.
    fn assert_no_leftovers(tt: &TurboTasks<TurboTasksBackend>, present: TaskId, missing: TaskId) {
        let storage = &tt.backend().storage;
        assert_eq!(
            storage.with_task(present, |t| t.gc_transient_ref_count()),
            Some(0),
            "the present task must not stay pinned"
        );
        assert!(
            storage.with_task(missing, |_| ()).is_none(),
            "the missing task must not leave an entry behind"
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    #[cfg_attr(target_family = "wasm", ignore = "no unwinding on wasm")]
    async fn task_pair_missing_endpoint_leaves_no_pins() {
        let tt = backend();
        let present = persistent(1);
        let missing = persistent(2);
        resident(&tt, present, TaskDataCategory::All);
        let msg = catch_missing_task_panic(|| {
            let mut ctx = ExecuteContext::new(&tt);
            let _ = ctx.task_pair(present, missing, TaskDataCategory::Meta);
        });
        assert!(msg.contains("task_pair, MustExist"), "{msg}");
        assert_no_leftovers(&tt, present, missing);
    }

    #[tokio::test(flavor = "multi_thread")]
    #[cfg_attr(target_family = "wasm", ignore = "no unwinding on wasm")]
    async fn task_pair_missing_transient_endpoint_leaves_no_entry() {
        let tt = backend();
        let present = persistent(1);
        let missing = TaskId::new(TRANSIENT_TASK_BIT | 2).unwrap();
        resident(&tt, present, TaskDataCategory::All);
        let msg = catch_missing_task_panic(|| {
            let mut ctx = ExecuteContext::new(&tt);
            let _ = ctx.task_pair(missing, present, TaskDataCategory::All);
        });
        assert!(msg.contains("task_pair, MustExist"), "{msg}");
        assert_no_leftovers(&tt, present, missing);
    }

    #[tokio::test(flavor = "multi_thread")]
    #[cfg_attr(target_family = "wasm", ignore = "no unwinding on wasm")]
    async fn prepare_tasks_missing_task_hands_off_the_rest_and_leaves_no_pins() {
        let present = persistent(1);
        let missing = persistent(2);
        let (tt, _dir) = persisted_tasks(&[present]);
        let mut seen = Vec::new();
        let msg = catch_missing_task_panic(|| {
            let mut ctx = ExecuteContext::new(&tt);
            ctx.for_each_task(
                [missing, present].map(|id| (id, TaskDataCategory::All)),
                "prepare missing",
                |guard, _| seen.push(guard.id()),
            );
        });
        assert!(msg.contains("prepare missing, MustExist"), "{msg}");
        assert_eq!(seen, [present], "the present task is still handed off");
        assert_no_leftovers(&tt, present, missing);
    }

    fn persisted_tasks(ids: &[TaskId]) -> (Arc<TurboTasks<TurboTasksBackend>>, tempfile::TempDir) {
        persisted_tasks_with(ids, &[])
    }

    /// A fresh backend over a store holding both categories for `ids` and only the data category
    /// for `data_only_ids`. None of the tasks is resident.
    fn persisted_tasks_with(
        ids: &[TaskId],
        data_only_ids: &[TaskId],
    ) -> (Arc<TurboTasks<TurboTasksBackend>>, tempfile::TempDir) {
        use turbo_bincode::{TurboBincodeBuffer, new_turbo_bincode_encoder};

        use crate::{BackingStorageOptions, GitVersionInfo, backing_storage::SnapshotItem};

        let dir = crate::utils::test_temp_dir::test_temp_dir().unwrap();
        let backing = crate::turbo_backing_storage(
            dir.path(),
            &GitVersionInfo {
                describe: "test-unversioned",
                dirty: false,
            },
            BackingStorageOptions {
                is_short_session: true,
                skip_compaction: true,
                ..Default::default()
            },
        )
        .unwrap()
        .0;
        let mut encoded_data = TurboBincodeBuffer::new();
        let mut encoded_meta = TurboBincodeBuffer::new();
        TaskStorage::default()
            .encode(
                SpecificTaskDataCategory::Data,
                &mut new_turbo_bincode_encoder(&mut encoded_data),
            )
            .unwrap();
        TaskStorage::default()
            .encode(
                SpecificTaskDataCategory::Meta,
                &mut new_turbo_bincode_encoder(&mut encoded_meta),
            )
            .unwrap();
        let items = ids
            .iter()
            .map(|&task_id| (task_id, true))
            .chain(data_only_ids.iter().map(|&task_id| (task_id, false)))
            .map(|(task_id, with_meta)| SnapshotItem::Put {
                task_id,
                data: Some(Box::from(&encoded_data[..])),
                meta: with_meta.then(|| Box::from(&encoded_meta[..])),
                task_type_hash: None,
                #[cfg(feature = "print_cache_item_size")]
                stats: Default::default(),
            })
            .collect::<Vec<_>>();
        backing.save_snapshot(None, vec![items]).unwrap();
        let tt = TurboTasks::new(TurboTasksBackend::new(
            BackendOptions {
                storage_mode: Some(StorageMode::ReadOnly),
                num_workers: Some(1),
                small_preallocation: true,
                ..Default::default()
            },
            backing,
        ));
        (tt, dir)
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn prepare_tasks_with_callback_handles_mixed_ready_and_disk_tasks_once() {
        let ready = persistent(1);
        let disk = [persistent(2), persistent(3)];
        let transient = TaskId::new(TRANSIENT_TASK_BIT | 4).unwrap();
        let (tt, _dir) = persisted_tasks(&[ready, disk[0], disk[1]]);
        resident(&tt, ready, TaskDataCategory::All);
        resident(&tt, transient, TaskDataCategory::All);
        let mut ctx = ExecuteContext::new(&tt);
        let mut seen = Vec::new();
        ctx.for_each_task(
            [disk[0], ready, disk[1], transient].map(|id| (id, TaskDataCategory::All)),
            "mixed ready and disk",
            |guard, _| seen.push(guard.id()),
        );
        // Ready tasks bypass batch entries; disk tasks still use the correct compressed indices.
        assert_eq!(seen, [ready, transient, disk[0], disk[1]]);
        for id in [ready, transient, disk[0], disk[1]] {
            let task = tt.backend().storage.access_mut(id);
            assert!(task.flags.is_restored(TaskDataCategory::All));
            assert_eq!(task.gc_transient_ref_count(), 0);
        }
    }

    #[tokio::test(flavor = "multi_thread")]
    #[cfg_attr(target_family = "wasm", ignore = "no unwinding on wasm")]
    async fn missing_category_does_not_wait_for_unrelated_peer_restore() {
        use std::{
            panic::{AssertUnwindSafe, catch_unwind},
            sync::mpsc,
            time::Duration,
        };

        let tt = backend();
        let id = persistent(4);
        tt.backend()
            .storage
            .access_mut(id)
            .flags
            .set_meta_restoring(true);
        let (sender, receiver) = mpsc::sync_channel(1);
        let worker_tt = tt.clone();
        let worker = std::thread::spawn(move || {
            let mut ctx = ExecuteContext::new(&worker_tt);
            let panicked = catch_unwind(AssertUnwindSafe(|| {
                let _ = ctx.task(id, TaskDataCategory::All);
            }))
            .is_err();
            sender.send(panicked).unwrap();
        });

        // Whether it timed out or not, release the synthetic peer before joining the worker.
        let completed_without_peer = receiver.recv_timeout(Duration::from_secs(2));
        tt.backend()
            .storage
            .access_mut(id)
            .flags
            .set_meta_restoring(false);
        tt.backend().storage.restored.notify(usize::MAX);
        worker.join().unwrap();
        assert!(
            completed_without_peer.unwrap(),
            "missing key must fail without waiting for Meta"
        );
        let task = tt.backend().storage.access_mut(id);
        assert!(!task.flags.data_restoring() && !task.flags.meta_restoring());
    }

    #[tokio::test(flavor = "multi_thread")]
    #[cfg_attr(target_family = "wasm", ignore = "no unwinding on wasm")]
    async fn prepare_tasks_does_not_publish_empty_category_while_peer_restores() {
        use std::{
            panic::{AssertUnwindSafe, catch_unwind},
            time::Duration,
        };

        let tt = backend();
        let id = persistent(3);
        tt.backend()
            .storage
            .access_mut(id)
            .flags
            .set_meta_restoring(true);
        let listener = tt.backend().storage.restored.listen();
        let worker_tt = tt.clone();
        let worker = std::thread::spawn(move || {
            let mut ctx = ExecuteContext::new(&worker_tt);
            catch_unwind(AssertUnwindSafe(|| {
                ctx.prepare_tasks([(id, TaskDataCategory::All)], "wait for peer");
            }))
            .is_err()
        });

        // Phase 1c has completed its empty Data read but is still waiting for the peer's Meta.
        let notified = tokio::time::timeout(Duration::from_secs(5), listener).await;
        let data_was_published = tt.backend().storage.access_mut(id).flags.data_restored();
        tt.backend()
            .storage
            .access_mut(id)
            .flags
            .set_meta_restoring(false);
        tt.backend().storage.restored.notify(usize::MAX);
        assert!(notified.is_ok(), "batch restore never reached Phase 1c");
        assert!(
            !data_was_published,
            "an empty Data read must not be visible as restored"
        );
        assert!(
            worker.join().unwrap(),
            "a missing task must still fail after the wait"
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    #[cfg_attr(target_family = "wasm", ignore = "no unwinding on wasm")]
    async fn missing_task_is_not_marked_present_after_must_exist_panics() {
        use std::panic::{AssertUnwindSafe, catch_unwind};

        let tt = backend();
        let present = persistent(1);
        let missing = persistent(2);
        resident(&tt, present, TaskDataCategory::All);
        for _ in 0..2 {
            let mut ctx = ExecuteContext::new(&tt);
            assert!(
                catch_unwind(AssertUnwindSafe(|| {
                    let _ = ctx.task_pair(present, missing, TaskDataCategory::Meta);
                }))
                .is_err()
            );
        }
        // The missing id must not become a restored task after either panic.
        assert!(
            !tt.backend()
                .storage
                .access_mut(missing)
                .flags
                .meta_restored()
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    #[cfg_attr(target_family = "wasm", ignore = "no unwinding on wasm")]
    async fn missing_batch_is_not_marked_present_after_must_exist_panics() {
        use std::panic::{AssertUnwindSafe, catch_unwind};

        let tt = backend();
        let missing = [persistent(1), persistent(2), persistent(3)];
        for _ in 0..2 {
            let mut ctx = ExecuteContext::new(&tt);
            assert!(
                catch_unwind(AssertUnwindSafe(|| {
                    ctx.prepare_tasks(
                        missing.map(|id| (id, TaskDataCategory::Meta)),
                        "retry missing",
                    );
                }))
                .is_err()
            );
        }
        for id in missing {
            assert!(!tt.backend().storage.access_mut(id).flags.meta_restored());
        }
    }

    /// Runs [`ExecuteContext::for_each_try_task_all`] and returns the ids handed to the callback.
    fn try_tasks(tt: &TurboTasks<TurboTasksBackend>, ids: &[TaskId]) -> Vec<TaskId> {
        let mut ctx = ExecuteContext::new(tt);
        let mut seen = Vec::new();
        ctx.for_each_try_task_all(ids.iter().copied(), "try tasks", |guard, _| {
            seen.push(guard.id())
        });
        seen
    }

    fn has_entry(tt: &TurboTasks<TurboTasksBackend>, id: TaskId) -> bool {
        tt.backend().storage.with_task(id, |_| ()).is_some()
    }

    fn assert_unpinned(tt: &TurboTasks<TurboTasksBackend>, id: TaskId) {
        assert_eq!(
            tt.backend()
                .storage
                .with_task(id, |t| t.gc_transient_ref_count()),
            Some(0)
        );
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn try_tasks_resident_handed_off() {
        let tt = backend();
        let present = persistent(1);
        let transient = TaskId::new(TRANSIENT_TASK_BIT | 2).unwrap();
        resident(&tt, present, TaskDataCategory::All);
        resident(&tt, transient, TaskDataCategory::All);
        restore_lookup_counts::reset();
        assert_eq!(try_tasks(&tt, &[present, transient]), [present, transient]);
        assert_eq!(restore_lookup_counts::get(), (0, 0));
        assert_unpinned(&tt, present);
        assert_unpinned(&tt, transient);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn try_tasks_paged_out_restored_with_batched_reads() {
        let ids = [persistent(1), persistent(2), persistent(3)];
        let (tt, _dir) = persisted_tasks(&ids);
        restore_lookup_counts::reset();
        assert_eq!(try_tasks(&tt, &ids), ids);
        // One batched read per category for the whole batch, no per-task reads.
        assert_eq!(restore_lookup_counts::get(), (0, 2));
        for id in ids {
            let task = tt.backend().storage.access_mut(id);
            assert!(task.flags.is_restored(TaskDataCategory::All));
            assert_eq!(task.gc_transient_ref_count(), 0);
        }
    }

    /// GC's prefetch restores each edge target with the category GC opens it with: `Data` for cell
    /// and output dependency targets, `Meta` for collectibles dependency targets, `All` for
    /// children and for targets needed with both. It also leaves the execution prefetch in place.
    #[tokio::test(flavor = "multi_thread")]
    async fn gc_prefetch_restores_the_categories_gc_opens() {
        use turbo_tasks::{CellId, CellKey, TraitTypeId, ValueTypeId};

        use crate::data::{CellRef, CollectiblesRef};

        let source = persistent(1);
        let output_dep = persistent(2);
        let cell_dep = persistent(3);
        let keyed_cell_dep = persistent(4);
        let collectibles_dep = persistent(5);
        let output_and_collectibles_dep = persistent(6);
        let child_and_cell_dep = persistent(7);
        let (tt, _dir) = persisted_tasks(&[
            output_dep,
            cell_dep,
            keyed_cell_dep,
            collectibles_dep,
            output_and_collectibles_dep,
            child_and_cell_dep,
        ]);
        resident(&tt, source, TaskDataCategory::All);
        let cell_ref = |task| CellRef {
            task,
            // SAFETY: only used as an opaque key; the registry is never consulted.
            cell: CellId::new(unsafe { ValueTypeId::new_unchecked(1) }, 0),
        };
        let collectibles_ref = |task| CollectiblesRef {
            task,
            // SAFETY: only used as an opaque key; the registry is never consulted.
            collectible_type: unsafe { TraitTypeId::new_unchecked(1) },
        };

        let mut ctx = ExecuteContext::new(&tt);
        let tasks = {
            let mut task = ctx.task(source, TaskDataCategory::All);
            assert!(task.add_output_dependencies(output_dep));
            assert!(task.add_output_dependencies(output_and_collectibles_dep));
            assert!(task.add_cell_dependencies(cell_ref(cell_dep)));
            assert!(task.add_cell_dependencies(cell_ref(child_and_cell_dep)));
            assert!(task.add_cell_dependencies_keyed((cell_ref(keyed_cell_dep), CellKey::hash(1))));
            assert!(task.add_collectibles_dependencies(collectibles_ref(collectibles_dep)));
            assert!(
                task.add_collectibles_dependencies(collectibles_ref(output_and_collectibles_dep))
            );
            assert!(task.add_children(child_and_cell_dep));
            task.gc_prefetch().expect("several targets to prefetch")
        };
        ctx.prepare_tasks(tasks, "gc prefetch test");

        let restored = |id| {
            let task = tt.backend().storage.access_mut(id);
            (task.flags.data_restored(), task.flags.meta_restored())
        };
        assert_eq!(restored(output_dep), (true, false));
        assert_eq!(restored(cell_dep), (true, false));
        assert_eq!(restored(keyed_cell_dep), (true, false));
        assert_eq!(restored(collectibles_dep), (false, true));
        assert_eq!(restored(output_and_collectibles_dep), (true, true));
        assert_eq!(restored(child_and_cell_dep), (true, true));

        // GC's prefetch didn't consume the execution prefetch, and after the execution prefetch
        // ran, GC skips its own.
        let mut task = ctx.task(source, TaskDataCategory::All);
        assert!(task.prefetch().is_some());
        assert!(task.gc_prefetch().is_none());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn try_tasks_missing_persistent_skipped() {
        let present = persistent(1);
        let missing = persistent(2);
        let (tt, _dir) = persisted_tasks(&[present]);
        assert_eq!(try_tasks(&tt, &[missing]), []);
        assert!(!has_entry(&tt, missing));
        // Also with the noop storage, where nothing exists on disk.
        let tt = backend();
        assert_eq!(try_tasks(&tt, &[missing]), []);
        assert!(!has_entry(&tt, missing));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn try_tasks_missing_transient_skipped() {
        let tt = backend();
        let missing = TaskId::new(TRANSIENT_TASK_BIT | 2).unwrap();
        restore_lookup_counts::reset();
        assert_eq!(try_tasks(&tt, &[missing]), []);
        // Transient tasks are never looked up on disk.
        assert_eq!(restore_lookup_counts::get(), (0, 0));
        assert!(!has_entry(&tt, missing));
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn try_tasks_deleted_skipped() {
        let tt = backend();
        let deleted = persistent(1);
        resident(&tt, deleted, TaskDataCategory::All);
        tt.backend()
            .storage
            .access_mut(deleted)
            .flags
            .set_deleted(true);
        assert_eq!(try_tasks(&tt, &[deleted]), []);
        // Like `try_task`, a soft-deleted task is left in place.
        assert!(has_entry(&tt, deleted));
        let mut ctx = ExecuteContext::new(&tt);
        assert!(ctx.try_task(deleted, TaskDataCategory::All).is_none());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn try_tasks_partial_category_skipped() {
        let present = persistent(1);
        let data_only = persistent(2);
        let (tt, _dir) = persisted_tasks_with(&[present], &[data_only]);
        assert_eq!(try_tasks(&tt, &[data_only, present]), [present]);
        assert!(!has_entry(&tt, data_only));
        // Matches `try_task`.
        let mut ctx = ExecuteContext::new(&tt);
        assert!(ctx.try_task(data_only, TaskDataCategory::All).is_none());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn try_tasks_no_backing_storage_skips_nonresident() {
        let tt = TurboTasks::new(TurboTasksBackend::new(
            BackendOptions {
                storage_mode: None,
                num_workers: Some(1),
                small_preallocation: true,
                ..Default::default()
            },
            noop_backing_storage(),
        ));
        let present = persistent(1);
        let missing = persistent(2);
        resident(&tt, present, TaskDataCategory::All);
        assert_eq!(try_tasks(&tt, &[missing, present]), [present]);
        assert!(!has_entry(&tt, missing));
        assert_unpinned(&tt, present);
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn try_tasks_missing_task_does_not_wait_for_peer_restore() {
        use std::{sync::mpsc, time::Duration};

        let tt = backend();
        let id = persistent(4);
        tt.backend()
            .storage
            .access_mut(id)
            .flags
            .set_meta_restoring(true);
        let (sender, receiver) = mpsc::sync_channel(1);
        let worker_tt = tt.clone();
        let worker = std::thread::spawn(move || {
            sender.send(try_tasks(&worker_tt, &[id])).unwrap();
        });

        // Whether it timed out or not, release the synthetic peer before joining the worker.
        let completed_without_peer = receiver.recv_timeout(Duration::from_secs(2));
        tt.backend()
            .storage
            .access_mut(id)
            .flags
            .set_meta_restoring(false);
        tt.backend().storage.restored.notify(usize::MAX);
        worker.join().unwrap();
        assert_eq!(
            completed_without_peer.expect("missing key must be skipped without waiting for Meta"),
            []
        );
        let task = tt.backend().storage.access_mut(id);
        assert!(!task.flags.data_restoring() && !task.flags.meta_restoring());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn try_tasks_mixed_batch() {
        let on_disk = persistent(1);
        let resident_task = persistent(2);
        let missing = persistent(3);
        let deleted = persistent(4);
        let missing_transient = TaskId::new(TRANSIENT_TASK_BIT | 5).unwrap();
        let (tt, _dir) = persisted_tasks(&[on_disk]);
        resident(&tt, resident_task, TaskDataCategory::All);
        resident(&tt, deleted, TaskDataCategory::All);
        tt.backend()
            .storage
            .access_mut(deleted)
            .flags
            .set_deleted(true);
        let mut seen = try_tasks(
            &tt,
            &[missing, on_disk, resident_task, missing_transient, deleted],
        );
        seen.sort();
        assert_eq!(seen, [on_disk, resident_task]);
        assert!(!has_entry(&tt, missing));
        assert!(!has_entry(&tt, missing_transient));
        assert_unpinned(&tt, on_disk);
        assert_unpinned(&tt, resident_task);
    }

    /// Claims both restores of `id` as a synthetic peer, runs [`try_tasks`] for `id` on another
    /// thread, checks it blocks on the peer (Phase 3), then lets the peer give up without
    /// restoring. Returns what the worker handed off.
    fn try_task_after_peer_gives_up(
        tt: &Arc<TurboTasks<TurboTasksBackend>>,
        id: TaskId,
    ) -> Vec<TaskId> {
        use std::{
            sync::mpsc::{self, RecvTimeoutError},
            time::Duration,
        };

        let set_peer_claims = |claimed: bool| {
            let mut task = tt.backend().storage.access_mut(id);
            task.flags.set_data_restoring(claimed);
            task.flags.set_meta_restoring(claimed);
        };
        set_peer_claims(true);
        let (sender, receiver) = mpsc::sync_channel(1);
        let worker_tt = tt.clone();
        let worker = std::thread::spawn(move || {
            sender.send(try_tasks(&worker_tt, &[id])).unwrap();
        });
        let blocked = receiver.recv_timeout(Duration::from_millis(200));
        // Release the synthetic peer before asserting, so the worker can always be joined.
        set_peer_claims(false);
        tt.backend().storage.restored.notify(usize::MAX);
        assert!(
            matches!(blocked, Err(RecvTimeoutError::Timeout)),
            "the worker must wait for the peer's restore"
        );
        let seen = receiver
            .recv_timeout(Duration::from_secs(10))
            .expect("the worker must finish once the peer is done");
        worker.join().unwrap();
        seen
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn try_tasks_waits_for_peer_then_restores() {
        let id = persistent(1);
        let (tt, _dir) = persisted_tasks(&[id]);
        assert_eq!(try_task_after_peer_gives_up(&tt, id), [id]);
        let task = tt.backend().storage.access_mut(id);
        assert!(task.flags.is_restored(TaskDataCategory::All));
        assert!(!task.flags.data_restoring() && !task.flags.meta_restoring());
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn try_tasks_waits_for_peer_then_skips_missing() {
        let present = persistent(1);
        let missing = persistent(2);
        let (tt, _dir) = persisted_tasks(&[present]);
        assert_eq!(try_task_after_peer_gives_up(&tt, missing), []);
        assert!(!has_entry(&tt, missing));
    }
}

/// Counts the persistent storage lookups made by restores on the current thread, so tests can
/// check that a batch of tasks is restored with batched reads.
#[cfg(test)]
mod restore_lookup_counts {
    use std::cell::Cell;

    thread_local! {
        /// (single-task lookups, batched lookups)
        static COUNTS: Cell<(usize, usize)> = const { Cell::new((0, 0)) };
    }

    pub(super) fn record(batch: bool) {
        COUNTS.with(|counts| {
            let (single, batched) = counts.get();
            counts.set(if batch {
                (single, batched + 1)
            } else {
                (single + 1, batched)
            });
        });
    }

    pub(super) fn reset() {
        COUNTS.with(|counts| counts.set((0, 0)));
    }

    /// (single-task lookups, batched lookups) since the last [`reset`].
    pub(super) fn get() -> (usize, usize) {
        COUNTS.with(Cell::get)
    }
}

#[cfg(test)]
mod task_by_type_tests {
    use tempfile::TempDir;
    use turbo_tasks::{
        TaskId, TurboTasks,
        cached_task_type::CachedTaskTypeArc,
        macro_helpers::{ArgMeta, NativeFunction, into_task_fn},
    };

    use super::*;
    use crate::{
        BackingStorageOptions,
        backend::{BackendOptions, StorageMode},
        backing_storage::compute_task_type_hash_from_components,
        database::{
            key_value_database::KeySpace, turbo::TurboKeyValueDatabase, write_batch::WriteBuffer,
        },
        kv_backing_storage::TurboBackingStorage,
        utils::test_temp_dir::test_temp_dir,
    };

    fn test_fn() {}

    // Hashing a task type for the type index needs the function's registry id, so register it.
    turbo_tasks::register_function!(
        TEST_FN = NativeFunction::new(
            "test_fn",
            "turbo-tasks-backend::task_by_type_tests::test_fn",
            ArgMeta::new::<(i32,)>(),
            &into_task_fn(test_fn),
            false,
            false,
            false,
        )
    );

    const ARG: (i32,) = (7,);

    fn persistent(id: u32) -> TaskId {
        TaskId::new(id).unwrap()
    }

    fn task_type() -> CachedTaskTypeArc {
        CachedTaskTypeArc::new(&TEST_FN, None, ARG)
    }

    /// A backend whose type index on disk names `candidates` for `test_fn(ARG)`, in order. No
    /// task data is written, so a candidate that is not made resident is missing on disk.
    fn backend(candidates: &[TaskId]) -> (Arc<TurboTasks<TurboTasksBackend>>, TempDir) {
        let tempdir = test_temp_dir().unwrap();
        let db = TurboKeyValueDatabase::new(
            tempdir.path().to_path_buf(),
            BackingStorageOptions {
                is_ci: false,
                // Disables background compaction, which needs a turbo-tasks context.
                is_short_session: true,
                skip_compaction: false,
            },
        )
        .unwrap();
        let hash = compute_task_type_hash_from_components(&TEST_FN, None, &ARG);
        let batch = db.write_batch().unwrap();
        for id in candidates {
            batch
                .put(
                    KeySpace::TaskCache,
                    WriteBuffer::Borrowed(&hash),
                    WriteBuffer::Borrowed(&(**id).to_le_bytes()),
                )
                .unwrap();
        }
        batch.commit().unwrap();

        let tt = TurboTasks::new(TurboTasksBackend::new(
            BackendOptions {
                // Restores from disk, but never writes.
                storage_mode: Some(StorageMode::ReadOnly),
                num_workers: Some(1),
                small_preallocation: true,
                ..Default::default()
            },
            TurboBackingStorage::new_in_memory(db),
        ));
        (tt, tempdir)
    }

    /// Makes `id` a fully restored, resident task of type `test_fn(ARG)`.
    fn resident(tt: &TurboTasks<TurboTasksBackend>, id: TaskId, deleted: bool) {
        let mut task = tt.backend().storage.access_mut(id);
        task.flags.set_restored(TaskDataCategory::All);
        task.set_persistent_task_type(task_type());
        task.flags.set_deleted(deleted);
    }

    fn task_by_type(tt: &TurboTasks<TurboTasksBackend>) -> Option<TaskId> {
        let mut ctx = ExecuteContext::new(tt);
        ctx.task_by_type(&TEST_FN, None, &ARG).map(|(id, _)| id)
    }

    #[tokio::test(flavor = "multi_thread")]
    async fn returns_live_candidate() {
        let live = persistent(1);
        let (tt, _tempdir) = backend(&[live]);
        resident(&tt, live, false);
        assert_eq!(task_by_type(&tt), Some(live));
    }

    /// GC removes a deleted task from `task_cache`, but the index names it until its tombstone
    /// commits. Its id must not be handed out again, since eviction may drop it at any time.
    #[tokio::test(flavor = "multi_thread")]
    async fn skips_deleted_candidate() {
        let deleted = persistent(1);
        let (tt, _tempdir) = backend(&[deleted]);
        resident(&tt, deleted, true);
        assert_eq!(task_by_type(&tt), None);
    }

    /// A candidate that eviction already dropped is missing from memory and disk. The lookup
    /// returns nothing rather than panicking, and leaves no entry behind for the missing task.
    #[tokio::test(flavor = "multi_thread")]
    async fn skips_missing_candidate() {
        let missing = persistent(1);
        let (tt, _tempdir) = backend(&[missing]);
        assert_eq!(task_by_type(&tt), None);
        assert!(
            tt.backend().storage.with_task(missing, |_| ()).is_none(),
            "the missing task must not leave an entry behind"
        );
    }

    /// After a reconnect mints a replacement, the index names both the deleted task and its
    /// replacement until the tombstone commits. The lookup must find the replacement.
    #[tokio::test(flavor = "multi_thread")]
    async fn skips_deleted_candidate_for_its_replacement() {
        let deleted = persistent(1);
        let replacement = persistent(2);
        let (tt, _tempdir) = backend(&[deleted, replacement]);
        resident(&tt, deleted, true);
        resident(&tt, replacement, false);
        assert_eq!(task_by_type(&tt), Some(replacement));
    }

    /// A backend over a store holding both categories of `ids`, each of type `test_fn((n,))` for
    /// its id `n`. None of the tasks is resident.
    fn persisted_typed_tasks(ids: &[TaskId]) -> (Arc<TurboTasks<TurboTasksBackend>>, TempDir) {
        use turbo_bincode::{TurboBincodeBuffer, new_turbo_bincode_encoder};

        use crate::backing_storage::SnapshotItem;

        let tempdir = test_temp_dir().unwrap();
        let db = TurboKeyValueDatabase::new(
            tempdir.path().to_path_buf(),
            BackingStorageOptions {
                is_ci: false,
                is_short_session: true,
                skip_compaction: true,
            },
        )
        .unwrap();
        let backing = TurboBackingStorage::new_in_memory(db);
        let items = ids
            .iter()
            .map(|&task_id| {
                let mut storage = TaskStorage::default();
                storage.set_persistent_task_type(CachedTaskTypeArc::new(
                    &TEST_FN,
                    None,
                    (*task_id as i32,),
                ));
                let mut data = TurboBincodeBuffer::new();
                let mut meta = TurboBincodeBuffer::new();
                storage
                    .encode(
                        SpecificTaskDataCategory::Data,
                        &mut new_turbo_bincode_encoder(&mut data),
                    )
                    .unwrap();
                storage
                    .encode(
                        SpecificTaskDataCategory::Meta,
                        &mut new_turbo_bincode_encoder(&mut meta),
                    )
                    .unwrap();
                SnapshotItem::Put {
                    task_id,
                    data: Some(Box::from(&data[..])),
                    meta: Some(Box::from(&meta[..])),
                    task_type_hash: None,
                    #[cfg(feature = "print_cache_item_size")]
                    stats: Default::default(),
                }
            })
            .collect::<Vec<_>>();
        backing.save_snapshot(None, vec![items]).unwrap();
        let tt = TurboTasks::new(TurboTasksBackend::new(
            BackendOptions {
                storage_mode: Some(StorageMode::ReadOnly),
                num_workers: Some(1),
                small_preallocation: true,
                ..Default::default()
            },
            backing,
        ));
        (tt, tempdir)
    }

    /// Batched restores populate `task_cache`, except under GC. A GC job prefetches dependencies
    /// that a peer job may collect after their locks are released (which removes their mappings).
    /// A later insert would map a type to a deleted task.
    #[tokio::test(flavor = "multi_thread")]
    async fn gc_batch_restore_does_not_populate_task_cache() {
        let ids = [persistent(1), persistent(2)];
        let cached = |tt: &TurboTasks<TurboTasksBackend>| {
            ids.map(|id| {
                let task_type = CachedTaskTypeArc::new(&TEST_FN, None, (*id as i32,));
                tt.backend()
                    .storage
                    .task_cache
                    .get(task_type.as_ref())
                    .map(|entry| *entry.value())
            })
        };

        let (tt, _tempdir) = persisted_typed_tasks(&ids);
        let collector = |_| {};
        let mut ctx = ExecuteContext::new_with_gc_collectible_for_testing(&tt, &collector);
        ctx.prepare_tasks(ids.map(|id| (id, TaskDataCategory::All)), "gc restore");
        drop(ctx);
        assert_eq!(cached(&tt), [None, None]);

        let (tt, _tempdir) = persisted_typed_tasks(&ids);
        let mut ctx = ExecuteContext::new(&tt);
        ctx.prepare_tasks(ids.map(|id| (id, TaskDataCategory::All)), "restore");
        drop(ctx);
        assert_eq!(cached(&tt), ids.map(Some));
    }
}

#[cfg(test)]
mod filter_transient_tracking_tests {
    //! Test that changes to transient data inside of `filter_transient` fields does not call
    //! `track_modification`.
    //!
    //! These live here (rather than next to the schema in
    //! `storage_schema.rs`) because the tracking accessors are only implemented by
    //! [`TaskGuard`], whose fields are private to this module.
    use turbo_tasks::{CellId, TRANSIENT_TASK_BIT, TaskId, ValueTypeId};

    use super::*;
    use crate::{
        backend::{
            TaskDataCategory,
            storage::{Storage, StorageOptions},
        },
        data::{CellRef, OutputValue},
    };

    fn persistent_task(id: u32) -> TaskId {
        assert!(id & TRANSIENT_TASK_BIT == 0);
        TaskId::new(id).unwrap()
    }

    fn transient_task(id: u32) -> TaskId {
        TaskId::new(id | TRANSIENT_TASK_BIT).unwrap()
    }

    fn cell_ref(task: TaskId) -> CellRef {
        CellRef {
            task,
            cell: CellId::new(unsafe { ValueTypeId::new_unchecked(1) }, 0),
        }
    }

    /// Build a `TaskGuard` for a persistent task, fully restored and with
    /// `All` category so `check_access` passes for both data and meta fields.
    /// The guard must be dropped before `storage` (enforced by the borrow).
    fn guard_for(storage: &Storage, task_id: TaskId) -> TaskGuard<'_> {
        let mut write = storage.access_mut(task_id);
        write.flags.set_restored(TaskDataCategory::All);
        TaskGuard::new(
            write,
            task_id,
            TaskDataCategory::All,
            TaskLockCounter::new(),
        )
    }

    #[test]
    fn autoset_add_remove_only_tracks_persistent_keys() {
        let storage = Storage::new(StorageOptions::for_tests());
        let task_id = persistent_task(1);

        // `children` is an AutoSet<TaskId> meta field with filter_transient.
        {
            let mut g = guard_for(&storage, task_id);
            assert!(g.add_children(transient_task(2)));
            assert!(
                !g.meta_modified(),
                "adding a transient child must not dirty meta"
            );
            // The entry is still stored in memory.
            assert!(g.children_contains(&transient_task(2)));

            assert!(g.add_children(persistent_task(3)));
            assert!(
                g.meta_modified(),
                "adding a persistent child must dirty meta"
            );
        }

        // Fresh task: removing a transient entry must not dirty; removing a
        // persistent entry must.
        let task_id = persistent_task(10);
        {
            let mut g = guard_for(&storage, task_id);
            // Seed via the tracked accessors, then clear the flag so the removal
            // assertions below start from a clean state. (`children_mut` is not
            // accessible cross-module, so we can't seed untracked here.)
            assert!(g.add_children(transient_task(11)));
            assert!(g.add_children(persistent_task(12)));
            g.task.flags.set_meta_modified(false);
            assert!(!g.meta_modified());

            assert!(g.remove_children(&transient_task(11)));
            assert!(
                !g.meta_modified(),
                "removing a transient child must not dirty meta"
            );

            assert!(g.remove_children(&persistent_task(12)));
            assert!(
                g.meta_modified(),
                "removing a persistent child must dirty meta"
            );
        }
    }

    #[test]
    fn autoset_extend_tracks_iff_any_persistent() {
        let storage = Storage::new(StorageOptions::for_tests());

        // Extend with only transient children: no meta modification.
        let task_id = persistent_task(1);
        {
            let mut g = guard_for(&storage, task_id);
            g.extend_children([transient_task(2), transient_task(3)]);
            assert!(g.children_contains(&transient_task(2)));
            assert!(
                !g.meta_modified(),
                "extending with only transient children must not dirty meta"
            );
        }

        // Extend with a mix: meta modification.
        let task_id = persistent_task(10);
        {
            let mut g = guard_for(&storage, task_id);
            g.extend_children([transient_task(11), persistent_task(12)]);
            assert!(
                g.meta_modified(),
                "extending with at least one persistent child must dirty meta"
            );
        }
    }

    #[test]
    fn countermap_update_count_only_tracks_persistent_keys() {
        let storage = Storage::new(StorageOptions::for_tests());
        let task_id = persistent_task(1);

        // `upper` is a CounterMap<TaskId> meta field with filter_transient.
        {
            let mut g = guard_for(&storage, task_id);
            let _ = g.update_upper_count(transient_task(2), 1);
            assert!(
                !g.meta_modified(),
                "bumping a transient upper must not dirty meta"
            );
            assert_eq!(g.get_upper(&transient_task(2)), Some(&1));

            let _ = g.update_upper_count(persistent_task(3), 1);
            assert!(
                g.meta_modified(),
                "bumping a persistent upper must dirty meta"
            );
        }
    }

    #[test]
    fn countermap_update_counts_batch_tracks_iff_any_persistent() {
        let storage = Storage::new(StorageOptions::for_tests());

        // followers: CounterMap<TaskId>, filter_transient, has update_counts.
        let task_id = persistent_task(1);
        {
            let mut g = guard_for(&storage, task_id);
            g.update_followers_counts([transient_task(2), transient_task(3)].into_iter(), 1);
            assert!(
                !g.meta_modified(),
                "batch of only transient followers must not dirty meta"
            );
        }

        let task_id = persistent_task(10);
        {
            let mut g = guard_for(&storage, task_id);
            g.update_followers_counts([transient_task(11), persistent_task(12)].into_iter(), 1);
            assert!(
                g.meta_modified(),
                "batch with a persistent follower must dirty meta"
            );
        }
    }

    #[test]
    fn direct_option_set_take_tracks_by_value_transience() {
        let storage = Storage::new(StorageOptions::for_tests());

        // `output` is a direct Option<OutputValue> meta field with filter_transient.
        // Setting a transient output: no meta modification.
        let task_id = persistent_task(1);
        {
            let mut g = guard_for(&storage, task_id);
            g.set_output(OutputValue::Output(transient_task(2)));
            assert!(
                !g.meta_modified(),
                "setting a transient output must not dirty meta"
            );
            assert!(g.get_output().is_some());
            // Taking a transient output: still no meta modification.
            assert!(g.take_output().is_some());
            assert!(
                !g.meta_modified(),
                "taking a transient output must not dirty meta"
            );
        }

        // Setting a persistent output: meta modification.
        let task_id = persistent_task(10);
        {
            let mut g = guard_for(&storage, task_id);
            g.set_output(OutputValue::Output(persistent_task(11)));
            assert!(
                g.meta_modified(),
                "setting a persistent output must dirty meta"
            );
        }

        // Taking a persistent output dirties meta (seed untracked first).
        let task_id = persistent_task(20);
        {
            let mut g = guard_for(&storage, task_id);
            g.typed_mut()
                .set_output(OutputValue::Cell(cell_ref(persistent_task(21))));
            assert!(!g.meta_modified());
            assert!(g.take_output().is_some());
            assert!(
                g.meta_modified(),
                "taking a persistent output must dirty meta"
            );
        }

        // REPLACE persistent -> transient must dirty meta: the old persistent
        // value was in the snapshot and is being removed, so the persisted form
        // changes even though the new value is transient. (Seed the persistent
        // value untracked, clear the flag, then replace.)
        let task_id = persistent_task(30);
        {
            let mut g = guard_for(&storage, task_id);
            g.typed_mut()
                .set_output(OutputValue::Output(persistent_task(31)));
            g.task.flags.set_meta_modified(false);
            assert!(!g.meta_modified());

            g.set_output(OutputValue::Output(transient_task(32)));
            assert!(
                g.meta_modified(),
                "replacing a persistent output with a transient one must dirty meta"
            );
        }

        // REPLACE transient -> transient must NOT dirty meta (neither value
        // persists).
        let task_id = persistent_task(40);
        {
            let mut g = guard_for(&storage, task_id);
            g.set_output(OutputValue::Output(transient_task(41)));
            assert!(!g.meta_modified());
            g.set_output(OutputValue::Output(transient_task(42)));
            assert!(
                !g.meta_modified(),
                "replacing one transient output with another must not dirty meta"
            );
        }
    }
}

#[cfg(test)]
mod cell_data_tracking_tests {
    //! `cell_data` writes track a Data modification only when the cell's value
    //! type persists something.
    use turbo_bincode::TurboBincodeBuffer;
    use turbo_tasks::{
        self as turbo_tasks, CellId, TRANSIENT_TASK_BIT, TaskId, ValueTypePersistence, VcValueType,
        registry,
    };

    use super::*;
    use crate::{
        backend::{
            TaskDataCategory,
            snapshot_coordinator::SnapshotCoordinator,
            storage::{Storage, StorageOptions, encode_snapshot_item, encode_task_contents},
            storage_schema::TaskStorageAccessors,
        },
        backing_storage::SnapshotItem,
    };

    #[turbo_tasks::value]
    struct PersistableV(#[allow(dead_code)] u32);

    #[turbo_tasks::value(eq = "manual")]
    struct InteriorMutableV {
        #[bincode(with = "turbo_tasks::parking_lot_mutex_bincode")]
        #[turbo_tasks(debug_ignore)]
        value: parking_lot::Mutex<u32>,
    }

    impl PartialEq for InteriorMutableV {
        fn eq(&self, _other: &Self) -> bool {
            false
        }
    }

    impl Eq for InteriorMutableV {}

    #[turbo_tasks::value(serialization = "skip")]
    struct SkipCheapV(#[allow(dead_code)] u32);

    #[turbo_tasks::value(serialization = "skip", evict = "never", cell = "new", eq = "manual")]
    struct SkipNeverV;

    #[turbo_tasks::value(serialization = "hash")]
    struct HashOnlyV(#[allow(dead_code)] u32);

    fn persistent_task(id: u32) -> TaskId {
        assert!(id & TRANSIENT_TASK_BIT == 0);
        TaskId::new(id).unwrap()
    }

    fn cell_of<V: VcValueType>(index: u32) -> CellId {
        CellId::new(V::get_value_type_id(), index)
    }

    fn persistence_of(cell: &CellId) -> &'static ValueTypePersistence {
        &registry::get_value_type(cell.type_id()).persistence
    }

    fn dummy_ref() -> SharedReference {
        SharedReference::new(triomphe::Arc::new(0u32))
    }

    fn guard_for(storage: &Storage, task_id: TaskId) -> TaskGuard<'_> {
        let mut write = storage.access_mut(task_id);
        write.flags.set_restored(TaskDataCategory::All);
        TaskGuard::new(
            write,
            task_id,
            TaskDataCategory::All,
            TaskLockCounter::new(),
        )
    }

    #[test]
    fn insert_tracks_only_for_persistable() {
        // Only `Persistable` cells reach the data snapshot, so only they dirty
        // the task. `Skip` and `HashOnly` values are dropped by `CellData::encode`
        // (HashOnly persists via the separate `cell_data_hash` field) — but both
        // are still stored in memory. Tracking is monotonic: a later persistable
        // write flips the flag even after skipped writes left it clean.
        let storage = Storage::new(StorageOptions::for_tests());
        let mut g = guard_for(&storage, persistent_task(1));

        let skip = cell_of::<SkipCheapV>(0);
        g.insert_cell_data(skip, dummy_ref(), persistence_of(&skip));
        assert!(!g.data_modified(), "Skip write must not dirty data");
        assert!(g.cell_data_contains(&skip), "Skip value still in memory");

        let hash_only = cell_of::<HashOnlyV>(0);
        g.insert_cell_data(hash_only, dummy_ref(), persistence_of(&hash_only));
        assert!(!g.data_modified(), "HashOnly write must not dirty data");
        assert!(g.cell_data_contains(&hash_only));

        let persistable = cell_of::<PersistableV>(0);
        g.insert_cell_data(persistable, dummy_ref(), persistence_of(&persistable));
        assert!(
            g.data_modified(),
            "Persistable write dirties data (monotonic: flips even after skipped writes)"
        );
    }

    #[test]
    fn remove_tracks_only_for_persistable() {
        let storage = Storage::new(StorageOptions::for_tests());
        let skip = cell_of::<SkipCheapV>(0);
        let persistable = cell_of::<PersistableV>(0);

        // Removing a Skip cell: no tracking.
        let mut g = guard_for(&storage, persistent_task(1));
        g.insert_cell_data(skip, dummy_ref(), persistence_of(&skip));
        assert!(!g.data_modified());
        assert!(g.remove_cell_data(&skip, persistence_of(&skip)).is_some());
        assert!(
            !g.data_modified(),
            "removing a Skip cell must not dirty data"
        );

        // Removing a Persistable cell: tracks. Seed via the tracking-free
        // TaskStorage accessor so the removal is the only tracked mutation.
        let mut g = guard_for(&storage, persistent_task(2));
        g.typed_mut()
            .cell_data_mut()
            .insert(persistable, dummy_ref());
        assert!(!g.data_modified());
        assert!(
            g.remove_cell_data(&persistable, persistence_of(&persistable))
                .is_some()
        );
        assert!(
            g.data_modified(),
            "removing a Persistable cell must dirty data"
        );
    }

    // `evict_after_snapshot` uses `parallel::for_each`/`map_collect`, which call
    // `block_in_place` internally and require a multi-threaded Tokio runtime.
    #[tokio::test(flavor = "multi_thread")]
    async fn skip_never_cell_survives_eviction_without_modified_flag() {
        // A Skip + evict="never" cell must be retained in memory by
        // `drop_partial` (which keys on Evictability, not the modified flag), so
        // a task that only wrote such a cell is both evictable-clean AND keeps the
        // value. This is the core safety property of not tracking Skip writes.
        let storage = Storage::new(StorageOptions::for_tests());
        let task_id = persistent_task(1);
        let cell = cell_of::<SkipNeverV>(0);

        {
            let mut g = guard_for(&storage, task_id);
            g.insert_cell_data(cell, dummy_ref(), persistence_of(&cell));
            assert!(
                !g.data_modified(),
                "a Skip cell write must leave the task clean for the snapshot"
            );
        }

        // Run the post-snapshot eviction sweep: the task is clean (not modified),
        // so data is eligible to drop, but the Skip+never value is retained as
        // residue. The entry stays in the map with the value still present.
        storage.evict_after_snapshot(None);

        let g = guard_for(&storage, task_id);
        assert!(
            g.cell_data_contains(&cell),
            "Skip + evict=never cell must survive eviction even though the task was never modified"
        );
    }

    /// Regression test for copy-on-write snapshots with interior-mutable cell contents.
    ///
    /// Cloning `TaskStorage` only clones the cell's `SharedReference` pointer, so a mutation
    /// through the shared value would also change the supposedly frozen snapshot copy. The
    /// pre-mutation state must instead be encoded when the task is modified during a snapshot.
    #[tokio::test(flavor = "multi_thread")]
    async fn modify_during_snapshot_encodes_interior_mutable_cell_contents() {
        let storage = Storage::new(StorageOptions::for_tests());
        let task_id = persistent_task(1);
        let cell = cell_of::<InteriorMutableV>(0);
        let value = SharedReference::new(triomphe::Arc::new(InteriorMutableV {
            value: parking_lot::Mutex::new(1),
        }));

        {
            let mut g = guard_for(&storage, task_id);
            g.insert_cell_data(cell, value.clone(), persistence_of(&cell));
            assert!(g.data_modified());
        }

        let expected = {
            let task = storage.access_mut(task_id);
            encode_task_contents(
                task_id,
                &task,
                SpecificTaskDataCategory::Data,
                &mut TurboBincodeBuffer::new(),
            )
            .unwrap()
        };

        let snapshot_guard = storage.start_snapshot();
        let process =
            |_: TaskId,
             _: &TaskStorage,
             _: TaskDataCategory,
             _: &mut TurboBincodeBuffer|
             -> SnapshotItem { panic!("the pre-encoded snapshot item must be used") };
        let coordinator = SnapshotCoordinator::new();
        let phase = coordinator.try_begin_snapshot().unwrap();
        let shards = storage.take_snapshot(&phase, snapshot_guard, &process, &|_| {}, false);
        drop(phase);

        {
            let mut g = guard_for(&storage, task_id);
            let _ = g.track_modification(SpecificTaskDataCategory::Data, "test");
            *value
                .downcast_ref::<InteriorMutableV>()
                .unwrap()
                .value
                .lock() = 2;
        }

        let items: Vec<_> = shards.into_iter().flatten().collect();
        assert_eq!(items.len(), 1);
        let SnapshotItem::Put { data, .. } = &items[0] else {
            panic!("expected a Put item");
        };
        assert_eq!(data.as_deref(), Some(&expected[..]));

        let live = {
            let task = storage.access_mut(task_id);
            encode_task_contents(
                task_id,
                &task,
                SpecificTaskDataCategory::Data,
                &mut TurboBincodeBuffer::new(),
            )
            .unwrap()
        };
        assert_ne!(live, expected, "the shared cell value really changed");
    }

    /// Regression test: a task that is part of the snapshot through one category must be copied
    /// on its first modification during the snapshot, even when that modification touches a
    /// category that isn't part of the snapshot.
    ///
    /// Meta is modified before the snapshot, data is clean. During the snapshot, data is modified
    /// first and then meta. The data modification must copy the captured meta, even though data
    /// itself wasn't captured; otherwise the snapshot would persist the already mutated meta.
    #[tokio::test(flavor = "multi_thread")]
    async fn modify_other_category_first_during_snapshot_preserves_snapshot_meta() {
        let storage = Storage::new(StorageOptions::for_tests());
        let task_id = persistent_task(1);
        {
            let mut g = guard_for(&storage, task_id);
            let _ = g.track_modification(SpecificTaskDataCategory::Meta, "test");
            assert!(!g.data_modified());
        }
        let expected_meta = {
            let task = storage.access_mut(task_id);
            encode_task_contents(
                task_id,
                &task,
                SpecificTaskDataCategory::Meta,
                &mut TurboBincodeBuffer::new(),
            )
            .unwrap()
        };

        let snapshot_guard = storage.start_snapshot();
        // Encodes the live state, like the backend does for tasks that weren't copied.
        let process = |task_id: TaskId,
                       task: &TaskStorage,
                       category: TaskDataCategory,
                       buffer: &mut TurboBincodeBuffer| {
            encode_snapshot_item(task_id, task, category, buffer).unwrap()
        };
        let coordinator = SnapshotCoordinator::new();
        let phase = coordinator.try_begin_snapshot().unwrap();
        let shards = storage.take_snapshot(&phase, snapshot_guard, &process, &|_| {}, false);
        drop(phase);

        {
            let mut g = guard_for(&storage, task_id);
            let cell = cell_of::<PersistableV>(0);
            g.insert_cell_data(cell, dummy_ref(), persistence_of(&cell));
            assert!(g.add_children(persistent_task(2)));
        }

        let items: Vec<_> = shards.into_iter().flatten().collect();
        assert_eq!(items.len(), 1);
        let SnapshotItem::Put { meta, data, .. } = &items[0] else {
            panic!("expected a Put item");
        };
        assert_eq!(
            meta.as_deref(),
            Some(&expected_meta[..]),
            "the snapshot must persist the meta from before the snapshot"
        );
        assert!(data.is_none(), "data wasn't modified before the snapshot");

        // Both modifications made during the snapshot are left for the next snapshot.
        let task = storage.access_mut(task_id);
        assert!(task.flags.meta_modified());
        assert!(task.flags.data_modified());
        assert!(!task.flags.any_snapshot_pending());
    }

    /// A pre-encoded (copy-on-write) item carries the cache size stats of the state it encoded,
    /// not the live state after the mutation that triggered the copy.
    #[cfg(feature = "print_cache_item_size")]
    #[tokio::test(flavor = "multi_thread")]
    async fn pre_encoded_item_carries_stats_captured_at_copy_time() {
        let storage = Storage::new(StorageOptions::for_tests());
        let task_id = persistent_task(1);
        {
            let mut g = guard_for(&storage, task_id);
            let _ = g.track_modification(SpecificTaskDataCategory::Meta, "test");
        }

        let (snapshot_guard, _) = storage.start_snapshot();
        let process =
            |_: TaskId,
             _: &TaskStorage,
             _: TaskDataCategory,
             _: &mut TurboBincodeBuffer|
             -> SnapshotItem { panic!("the pre-encoded snapshot item must be used") };
        let coordinator = SnapshotCoordinator::new();
        let phase = coordinator.try_begin_snapshot().unwrap();
        let shards = storage.take_snapshot(&phase, snapshot_guard, &process, &|_| {}, false);
        drop(phase);

        // The tracked add copies the task (no children yet) before inserting the child.
        {
            let mut g = guard_for(&storage, task_id);
            assert!(g.add_children(persistent_task(2)));
        }

        let items: Vec<_> = shards.into_iter().flatten().collect();
        assert_eq!(items.len(), 1);
        let SnapshotItem::Put { stats, .. } = &items[0] else {
            panic!("expected a Put item");
        };
        assert_eq!(stats.counts.children, 0);
        assert_eq!(storage.access_mut(task_id).meta_counts().children, 1);
    }
}

#[cfg(test)]
mod unreadable_cache_tests {
    use std::io::{Read, Seek, SeekFrom, Write};

    use turbo_tasks::{PersistentCacheUnreadablePanic, TaskId, TurboTasks};

    use super::*;
    use crate::{
        BackingStorageOptions,
        backend::{BackendOptions, StorageMode, storage_schema::TaskStorage},
        database::{turbo::TurboKeyValueDatabase, write_batch::WriteBuffer},
        kv_backing_storage::TurboBackingStorage,
        utils::test_temp_dir::test_temp_dir,
    };

    const STORAGE_OPTIONS: BackingStorageOptions = BackingStorageOptions {
        is_ci: false,
        is_short_session: true,
        skip_compaction: true,
    };

    /// When a batch restore fails because a database file is unreadable, each task's copy of the
    /// error is still marked, so the restore panic reports the unreadable file.
    #[test]
    fn batch_restore_error_keeps_the_unreadable_marker() {
        let error = batch_restore_error(
            TaskDataCategory::Data,
            "checksum mismatch",
            Some("00000007.sst"),
        );
        assert_eq!(
            CacheFileUnreadable::find(&error).map(CacheFileUnreadable::file_name),
            Some("00000007.sst")
        );
        assert_eq!(
            error.to_string(),
            "Batch data restore failed: checksum mismatch"
        );

        let error = batch_restore_error(TaskDataCategory::Data, "some bug", None);
        assert!(CacheFileUnreadable::find(&error).is_none());
    }

    /// Restoring a task whose data is in a database file that was modified after the database was
    /// opened panics with a [`PersistentCacheUnreadablePanic`] instead of a generic panic.
    // Default worker count like the other database tests: under the WASI test host, file
    // descriptors are per thread.
    #[tokio::test(flavor = "multi_thread")]
    #[cfg_attr(target_family = "wasm", ignore = "no unwinding on wasm")]
    async fn restoring_from_a_corrupted_database_file_panics_as_unreadable() -> anyhow::Result<()> {
        let tempdir = test_temp_dir()?;
        let path = tempdir.path();
        let task_id = TaskId::new(1).unwrap();
        {
            let db = TurboKeyValueDatabase::new(path.to_path_buf(), STORAGE_OPTIONS)?;
            let batch = db.write_batch()?;
            for category in [
                SpecificTaskDataCategory::Meta,
                SpecificTaskDataCategory::Data,
            ] {
                let mut buffer = turbo_bincode::TurboBincodeBuffer::new();
                TaskStorage::new().encode(
                    category,
                    &mut turbo_bincode::new_turbo_bincode_encoder(&mut buffer),
                )?;
                batch.put(
                    category.key_space(),
                    WriteBuffer::Borrowed(&(*task_id).to_le_bytes()),
                    WriteBuffer::Borrowed(&buffer),
                )?;
            }
            batch.commit()?;
            db.shutdown();
        }

        let db = TurboKeyValueDatabase::new(path.to_path_buf(), STORAGE_OPTIONS)?;
        // Opening reads only the block offsets and the index block of each SST file, so the first
        // block (a key block) is read by the lookup that restores the task. Flip a byte of its
        // data, right after its 8-byte header, without changing the file length.
        for entry in std::fs::read_dir(path)? {
            let entry = entry?;
            if entry.path().extension().is_some_and(|ext| ext == "sst") {
                let mut file = std::fs::OpenOptions::new()
                    .read(true)
                    .write(true)
                    .open(entry.path())?;
                let mut byte = [0u8];
                file.seek(SeekFrom::Start(8))?;
                file.read_exact(&mut byte)?;
                file.seek(SeekFrom::Start(8))?;
                file.write_all(&[!byte[0]])?;
            }
        }

        let tt = TurboTasks::new(TurboTasksBackend::new(
            BackendOptions {
                storage_mode: Some(StorageMode::ReadOnly),
                num_workers: Some(1),
                small_preallocation: true,
                ..Default::default()
            },
            TurboBackingStorage::new_in_memory(db),
        ));
        let payload = std::panic::catch_unwind(std::panic::AssertUnwindSafe(|| {
            let mut ctx = ExecuteContext::new(&tt);
            let _ = ctx.task(task_id, TaskDataCategory::All);
        }))
        .expect_err("restoring the task must panic");
        let panic = payload
            .downcast_ref::<PersistentCacheUnreadablePanic>()
            .unwrap_or_else(|| {
                panic!(
                    "unexpected panic payload: {:?}",
                    payload
                        .downcast_ref::<String>()
                        .map(String::as_str)
                        .or_else(|| payload.downcast_ref::<&str>().copied())
                )
            });
        assert!(
            panic
                .message
                .contains("Turbopack's filesystem cache could not be read"),
            "{}",
            panic.message
        );
        assert!(
            panic.message.contains("checksum mismatch"),
            "{}",
            panic.message
        );
        Ok(())
    }
}
