use std::cmp::min;

use smallvec::{SmallVec, smallvec};
use turbo_tasks::{TaskId, TraitTypeId};

use crate::{
    backend::{
        TaskDataCategory,
        operation::{
            AggregatedDataUpdate, AggregationUpdateJob, AggregationUpdateQueue,
            CollectiblesUpdateVec, ExecuteContext, TaskGuard, stage_outgoing_collectibles,
        },
        storage_schema::TaskStorageAccessors,
    },
    data::{CollectibleRef, InProgressState},
    utils::swap_retain,
};

pub struct UpdateCollectibleOperation;

impl UpdateCollectibleOperation {
    pub fn run(task_id: TaskId, collectible: CollectibleRef, count: i32, ctx: ExecuteContext<'_>) {
        Self::run_batch(task_id, smallvec![(collectible, count)], ctx);
    }

    /// Applies all count changes to the task under one guard and propagates one aggregated update.
    pub fn run_batch(
        task_id: TaskId,
        mut collectibles: CollectiblesUpdateVec,
        mut ctx: ExecuteContext<'_>,
    ) {
        if collectibles.is_empty() {
            return;
        }
        let mut task = ctx.task(task_id, TaskDataCategory::All);
        if collectibles.iter().any(|&(_, count)| count < 0)
            && task
                .get_persistent_task_type()
                .is_some_and(|t| !t.native_fn.is_root)
        {
            drop(task);
            panic!(
                "Removing collectibles from non-root task {} (emitting task: {}). The `root` \
                 attribute is missing on the task.",
                ctx.debug_get_task_description(task_id),
                ctx.debug_get_task_description(task_id)
            );
        }
        swap_retain(&mut collectibles, |(collectible, count)| {
            if let Some(outdated) = task.get_outdated_collectibles(collectible).copied() {
                if *count > 0 && outdated > 0 {
                    let shared = min(*count, outdated);
                    let _ =
                        task.update_outdated_collectibles_positive_crossing(*collectible, -shared);
                    *count -= shared;
                } else if *count < 0 && outdated < 0 {
                    let shared = min(-*count, -outdated);
                    let _ =
                        task.update_outdated_collectibles_positive_crossing(*collectible, shared);
                    *count += shared;
                }
            }
            if *count == 0 {
                return false;
            }
            // Only actual changes belong to this generation. Re-emitting a completed generation's
            // collectible merely cancels against `outdated_collectibles` above.
            if let Some(InProgressState::InProgress(in_progress)) = task.get_in_progress_mut() {
                let delta = in_progress
                    .collectible_deltas
                    .entry(*collectible)
                    .or_default();
                *delta += *count;
                if *delta == 0 {
                    in_progress.collectible_deltas.remove(collectible);
                }
            }
            true
        });
        let mut queue = AggregationUpdateQueue::new();
        Self::apply(&mut task, collectibles, &mut queue);
        drop(task);
        queue.execute(&mut ctx);
    }

    /// Undo only the aborted generation's actual deltas, while still owning its task guard.
    /// Engine rollback is not user-level `unemit`: a non-root task can emit, so it must also be
    /// possible to undo its emissions. Do not reconcile these reversals against outdated entries
    /// or record them as a new generation's changes.
    pub(in crate::backend) fn rollback(
        task: &mut TaskGuard<'_>,
        deltas: impl IntoIterator<Item = (CollectibleRef, i32)>,
        queue: &mut AggregationUpdateQueue,
    ) {
        Self::apply(
            task,
            deltas
                .into_iter()
                .map(|(key, count)| (key, -count))
                .collect(),
            queue,
        );
    }

    fn apply(
        task: &mut TaskGuard<'_>,
        collectibles: CollectiblesUpdateVec,
        queue: &mut AggregationUpdateQueue,
    ) {
        let mut invalidated_types: SmallVec<[TraitTypeId; 1]> = SmallVec::new();
        for &(collectible, count) in &collectibles {
            if task.update_collectibles_positive_crossing(collectible, count)
                && !invalidated_types.contains(&collectible.collectible_type)
            {
                invalidated_types.push(collectible.collectible_type);
            }
        }
        for ty in invalidated_types {
            let dependent: SmallVec<[TaskId; 4]> = task
                .iter_collectibles_dependents()
                .filter_map(|(collectible_type, task)| (collectible_type == ty).then_some(task))
                .collect();
            if !dependent.is_empty() {
                queue.push(AggregationUpdateJob::InvalidateDueToCollectiblesChange {
                    task_ids: dependent,
                    collectibles_task: task.id(),
                    collectible_type: ty,
                });
            }
        }
        if !collectibles.is_empty() {
            let mut update = AggregatedDataUpdate::new().collectibles_update(collectibles);
            stage_outgoing_collectibles(task, &mut update);
            queue.extend(AggregationUpdateJob::data_update(task, update));
        }
    }
}
