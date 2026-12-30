//! Task invalidation and dirty propagation.
//!
//! [`invalidate`] marks tasks as dirty, propagates the new dirty state to their aggregating upper
//! nodes, and then schedules the tasks for re-execution.

use smallvec::SmallVec;
#[cfg(feature = "task_dirty_cause")]
use turbo_tasks::TaskDirtyCause;
use turbo_tasks::{TaskExecutionReason, TaskId, TaskPriority, event::EventDescription};

use crate::{
    backend::{
        operation::{
            ExecuteContext, TaskGuard,
            aggregation_update::{
                AggregationUpdateJob, AggregationUpdateQueue, ComputeDirtyAndCleanUpdate,
            },
        },
        storage_schema::{ActivenessAccessors, TaskStorageAccessors},
    },
    data::{Dirtyness, InProgressState, InProgressStateInner},
};

/// The tasks an invalidation made dirty that need to be scheduled, with their priorities.
pub type TasksToSchedule = SmallVec<[(TaskId, TaskPriority); 4]>;

/// Invalidates `task_ids`. Callers must not pass duplicate ids (the bulk task access expects
/// unique ids, and deduplicating here would cost every invalidation).
pub fn invalidate(
    task_ids: impl IntoIterator<Item = TaskId>,
    #[cfg(feature = "task_dirty_cause")] cause: TaskDirtyCause,
    mut ctx: ExecuteContext<'_>,
) {
    let to_schedule = invalidate_without_scheduling(
        task_ids,
        #[cfg(feature = "task_dirty_cause")]
        cause,
        &mut ctx,
    );
    ctx.schedule_tasks(&to_schedule);
}

/// Like [`invalidate`], but returns the tasks to schedule instead of scheduling them. The new dirty
/// state has been propagated to the aggregating uppers when this returns.
///
/// The tasks must be scheduled only after the dirty state of every task of the invalidation has
/// been propagated. A scheduled task can start right away. Its reads that wait for the dirty state
/// of an aggregating task (e.g. strongly consistent reads) must already see the other tasks dirtied
/// by the same invalidation.
pub fn invalidate_without_scheduling(
    task_ids: impl IntoIterator<Item = TaskId>,
    #[cfg(feature = "task_dirty_cause")] cause: TaskDirtyCause,
    ctx: &mut ExecuteContext<'_>,
) -> TasksToSchedule {
    // Debug builds collect the ids to check they are unique. Release builds stream them.
    #[cfg(debug_assertions)]
    let task_ids = {
        let task_ids: Vec<TaskId> = task_ids.into_iter().collect();
        debug_assert!(
            task_ids.len() <= 1
                || task_ids.iter().collect::<rustc_hash::FxHashSet<_>>().len() == task_ids.len(),
            "invalidate() must not be called with duplicate task ids: {task_ids:?}"
        );
        task_ids
    };
    let task_ids = task_ids.into_iter();
    let mut queue = AggregationUpdateQueue::new();
    // The tasks to schedule are collected and handed to the scheduler as one batch, which takes
    // the scheduler's queue lock once instead of once per task.
    let mut to_schedule = TasksToSchedule::with_capacity(task_ids.size_hint().0);
    // Tasks that no longer exist are skipped, there is nothing to invalidate. Tasks that are not
    // resident are restored from persistent storage in batches.
    ctx.for_each_try_task_all(task_ids, "invalidate", |mut task, ctx| {
        if let Some(parent_priority) = make_task_dirty_without_scheduling(
            &mut task,
            true,
            #[cfg(feature = "task_dirty_cause")]
            cause.clone(),
            &mut queue,
            ctx,
        ) {
            to_schedule.push((
                task.id(),
                ctx.schedule_task_priority(&task, parent_priority),
            ));
        }
    });
    // Propagate the new dirty state to the aggregating uppers before the tasks are scheduled. The
    // propagation can invalidate more tasks (collectibles dependents), which join the batch.
    to_schedule.extend(queue.execute_without_scheduling(ctx));
    to_schedule
}

/// Requires the guard to be allocated with [`TaskDataCategory::All`]
///
/// [`TaskDataCategory::All`]: crate::backend::storage::TaskDataCategory::All
pub fn make_task_dirty_internal(
    task: &mut TaskGuard<'_>,
    make_stale: bool,
    #[cfg(feature = "task_dirty_cause")] cause: TaskDirtyCause,
    queue: &mut AggregationUpdateQueue,
    ctx: &mut ExecuteContext<'_>,
) {
    if let Some(parent_priority) = make_task_dirty_without_scheduling(
        task,
        make_stale,
        #[cfg(feature = "task_dirty_cause")]
        cause,
        queue,
        ctx,
    ) {
        ctx.schedule_task(task, parent_priority);
    }
}

/// Like [`make_task_dirty_internal`], but instead of scheduling the task it returns the parent
/// priority to schedule it with (see [`ExecuteContext::schedule_task`]). The task is already marked
/// as scheduled when this returns `Some`, so the caller must schedule it.
///
/// Requires the guard to be allocated with [`TaskDataCategory::All`]
///
/// [`TaskDataCategory::All`]: crate::backend::storage::TaskDataCategory::All
#[must_use]
pub fn make_task_dirty_without_scheduling(
    task: &mut TaskGuard<'_>,
    make_stale: bool,
    #[cfg(feature = "task_dirty_cause")] cause: TaskDirtyCause,
    queue: &mut AggregationUpdateQueue,
    ctx: &mut ExecuteContext<'_>,
) -> Option<TaskPriority> {
    // There must be no way to invalidate immutable tasks. If there would be a way the task is not
    // immutable.
    #[cfg(any(debug_assertions, feature = "verify_immutable"))]
    if task.immutable() {
        #[cfg(feature = "task_dirty_cause")]
        let extra_info = format!(" Invalidation cause: {cause}");
        #[cfg(not(feature = "task_dirty_cause"))]
        let extra_info = "";

        panic!(
            "Task {} is immutable, but was made dirty. This should not happen and is a \
             bug.{extra_info}",
            task.get_task_description(),
        );
    }

    #[cfg(feature = "trace_task_dirty")]
    let task_name = task.get_task_name();
    #[cfg(feature = "trace_task_dirty")]
    let task_id = task.id();
    if make_stale
        && let Some(InProgressState::InProgress(InProgressStateInner { stale, .. })) =
            task.get_in_progress_mut()
        && !*stale
    {
        #[cfg(feature = "trace_task_dirty")]
        let _span = tracing::trace_span!(
            "make task stale",
            task_id = display(task_id),
            name = task_name,
            cause = %cause
        )
        .entered();
        *stale = true;
    }
    let current = task.get_dirty();
    let parent_priority = ctx.get_current_task_priority();
    let parent_priority = if matches!(parent_priority, TaskPriority::Recomputation) {
        // When an invalidation was triggered during recomputation (or an initial execution that was
        // triggered from recomputation), we do not want to treat that as recomputation.
        // That would make recomputation to be very viral, and breaks ordering. So we reset
        // execution order to initial.
        TaskPriority::Initial
    } else {
        parent_priority
    };
    let (old_self_dirty, old_current_session_self_clean, parent_priority) = match current {
        Some(Dirtyness::Dirty {
            parent_priority: current_priority,
            ..
        }) => {
            #[cfg(feature = "trace_task_dirty")]
            let _span = tracing::trace_span!(
                "task already dirty",
                task_id = display(task_id),
                name = task_name,
                cause = %cause
            )
            .entered();
            // already dirty
            if matches!(*current_priority, TaskPriority::Initial)
                || *current_priority > parent_priority
            {
                // Update the priority to be the lower one
                task.set_dirty(Dirtyness::Dirty {
                    parent_priority,
                    #[cfg(feature = "task_dirty_cause")]
                    cause,
                });
            }
            return None;
        }
        Some(Dirtyness::SessionDependent) => {
            task.set_dirty(Dirtyness::Dirty {
                parent_priority,
                #[cfg(feature = "task_dirty_cause")]
                cause: cause.clone(),
            });
            // It was a session-dependent dirty before, so we need to remove that clean count
            let was_current_session_clean = task.current_session_clean();
            if was_current_session_clean {
                task.set_current_session_clean(false);
                // There was a clean count for a session. If it was the current session, we need to
                // propagate that change.
                (true, true, parent_priority)
            } else {
                #[cfg(feature = "trace_task_dirty")]
                let _span = tracing::trace_span!(
                    "session-dependent task already dirty",
                    name = task_name,
                    cause = %cause
                )
                .entered();
                // already dirty
                return None;
            }
        }
        None => {
            task.set_dirty(Dirtyness::Dirty {
                parent_priority,
                #[cfg(feature = "task_dirty_cause")]
                cause: cause.clone(),
            });
            // It was clean before, so we need to increase the dirty count
            (false, false, parent_priority)
        }
    };

    let new_self_dirty = true;
    let new_current_session_self_clean = false;

    let dirty_container_count = task
        .get_aggregated_dirty_container_count()
        .copied()
        .unwrap_or_default();
    let current_session_clean_container_count = task
        .get_aggregated_current_session_clean_container_count()
        .copied()
        .unwrap_or_default();

    #[cfg(feature = "trace_task_dirty")]
    let _span = tracing::trace_span!(
        "make task dirty",
        task_id = display(task_id),
        name = task_name,
        cause = %cause
    )
    .entered();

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

    if let Some(aggregated_update) = result.aggregated_update(task.id()) {
        queue.extend(AggregationUpdateJob::data_update(task, aggregated_update));
    }

    let should_schedule = !ctx.should_track_activeness() || task.is_active();

    if should_schedule {
        let description = EventDescription::new(|| task.get_task_desc_fn());
        if task.add_scheduled(TaskExecutionReason::Invalidated, description) {
            return Some(parent_priority);
        }
    }
    None
}
