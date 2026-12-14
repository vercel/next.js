#![feature(arbitrary_self_types)]
#![feature(arbitrary_self_types_pointers)]
#![allow(clippy::needless_return)] // tokio macro-generated code doesn't respect this

mod util;

use std::sync::atomic::{AtomicU32, Ordering};

use anyhow::Result;
use turbo_tasks::{Completion, CompletionBag, ResolvedVc, State, Vc};
use turbo_tasks_backend::TestSnapshotOutcome;

use crate::util::create_tt;

static COMPLETION_EXECUTIONS: AtomicU32 = AtomicU32::new(0);

#[turbo_tasks::value(transparent)]
struct Step(State<u32>);

/// `key` only distinguishes the states.
#[turbo_tasks::function(operation, root)]
fn create_step_operation(key: u32) -> Vc<Step> {
    let _ = key;
    Step(State::new(0)).cell()
}

#[turbo_tasks::function(operation, root)]
fn create_bag_operation() -> Vc<CompletionBag> {
    CompletionBag::new().cell()
}

/// A completion that changes whenever `step` changes.
#[turbo_tasks::function(operation)]
async fn step_completion(step: ResolvedVc<Step>) -> Result<Vc<Completion>> {
    COMPLETION_EXECUTIONS.fetch_add(1, Ordering::SeqCst);
    let _ = *step.await?.get();
    Ok(Completion::new())
}

/// Like an evaluation: observes its completion, reads the bag, then pushes what it observed.
#[turbo_tasks::function(operation, root)]
async fn push_operation(bag: ResolvedVc<CompletionBag>, step: ResolvedVc<Step>) -> Result<Vc<()>> {
    let observed = CompletionBag::observe(step_completion(step)).await?;
    bag.invalidation_count().await?;
    bag.await?.push(observed);
    Ok(Vc::cell(()))
}

#[turbo_tasks::function(operation, root)]
async fn count_operation(bag: ResolvedVc<CompletionBag>) -> Result<Vc<u32>> {
    Ok(Vc::cell(*bag.invalidation_count().await?))
}

/// A contained completion that is evicted from memory and restored from the persistent cache
/// without changing must not count as changed, and a later real change must still be detected.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn completion_bag_survives_eviction() {
    let (tt, _persistence_dir) = create_tt("completion_bag_survives_eviction");
    let tt2 = tt.clone();

    let result = turbo_tasks::run_once(tt.clone(), async move {
        let step_a_op = create_step_operation(1);
        let step_a = step_a_op.resolve().strongly_consistent().await?;
        let step_b_op = create_step_operation(2);
        let step_b = step_b_op.resolve().strongly_consistent().await?;
        let bag = create_bag_operation()
            .resolve()
            .strongly_consistent()
            .await?;

        push_operation(bag, step_a)
            .read_strongly_consistent()
            .await?;
        assert_eq!(*count_operation(bag).read_strongly_consistent().await?, 0);
        let executions = COMPLETION_EXECUTIONS.load(Ordering::SeqCst);

        let TestSnapshotOutcome {
            had_new_data,
            eviction_counts,
            ..
        } = tt2.backend().snapshot_and_evict_for_testing(&tt2);
        assert!(had_new_data, "the snapshot should have persisted data");
        assert!(
            eviction_counts.full > 0,
            "expected tasks to be evicted: {eviction_counts:?}"
        );

        // Adding another completion makes the bag compare its contained completions again,
        // restoring the unchanged one from the persistent cache.
        push_operation(bag, step_b)
            .read_strongly_consistent()
            .await?;
        assert_eq!(
            *count_operation(bag).read_strongly_consistent().await?,
            0,
            "an unchanged completion must not count as changed after it was evicted"
        );
        // Only the added completion executed; the restored one didn't execute again.
        assert_eq!(COMPLETION_EXECUTIONS.load(Ordering::SeqCst), executions + 1);

        // A real change of the evicted completion is still detected.
        let step_a_state = step_a_op.read_strongly_consistent().await?;
        step_a_state.set(1);
        assert_eq!(*count_operation(bag).read_strongly_consistent().await?, 1);

        anyhow::Ok(())
    })
    .await;
    tt.stop_and_wait().await;
    result.unwrap();
}
