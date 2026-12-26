#![feature(arbitrary_self_types)]
#![feature(arbitrary_self_types_pointers)]
#![allow(clippy::needless_return)] // tokio macro-generated code doesn't respect this

//! An eventually consistent read of an aggregating task waits until the aggregated subgraph of
//! that task is clean, so the reader doesn't observe the task while its children still recompute.

use std::{
    sync::atomic::{AtomicU32, Ordering},
    time::Duration,
};

use anyhow::Result;
use turbo_tasks::{ResolvedVc, State, Vc};
use turbo_tasks_testing::{Registration, register, run_once};

static REGISTRATION: Registration = register!();

/// The state value the last execution of `slow_child` finished with.
static CHILD_DONE: AtomicU32 = AtomicU32::new(0);

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn read_of_aggregating_task_waits_for_dirty_children() {
    run_once(&REGISTRATION, async || {
        let holder_op = make_holder_operation();
        let holder = holder_op.resolve().strongly_consistent().await?;
        let state = holder_op.read_strongly_consistent().await?;
        // The test runs again with a persistent cache, so start after the last value.
        let base = *reader_operation(holder).read_strongly_consistent().await?;
        for value in base + 1..=base + 3 {
            state.state.set(value);
            // `reader_operation` and `slow_child` are invalidated. `outer_operation` stays clean,
            // because the output of `slow_child` doesn't change, but `slow_child` is dirty in its
            // aggregated subgraph while it recomputes.
            assert_eq!(
                *reader_operation(holder).read_strongly_consistent().await?,
                value,
                "the reader observed `outer_operation` before its subgraph was clean"
            );
        }
        anyhow::Ok(())
    })
    .await
    .unwrap()
}

#[turbo_tasks::value(evict = "never")]
struct Holder {
    state: State<u32>,
}

#[turbo_tasks::function(operation, root)]
fn make_holder_operation() -> Vc<Holder> {
    Holder {
        state: State::new(0),
    }
    .cell()
}

/// Re-executes on every state change, and reads `outer_operation` eventually consistently.
#[turbo_tasks::function(operation, root)]
async fn reader_operation(holder: ResolvedVc<Holder>) -> Result<Vc<u32>> {
    let _ = holder.await?.state.get();
    outer_operation(holder).connect().await?;
    Ok(Vc::cell(CHILD_DONE.load(Ordering::SeqCst)))
}

/// An aggregating task (roots are aggregating) that only depends on the unchanging output of
/// `slow_child`, so it stays clean while `slow_child` recomputes.
#[turbo_tasks::function(operation, root)]
async fn outer_operation(holder: ResolvedVc<Holder>) -> Result<Vc<()>> {
    slow_child(*holder).await?;
    Ok(Vc::cell(()))
}

#[turbo_tasks::function]
async fn slow_child(holder: Vc<Holder>) -> Result<Vc<()>> {
    let value = holder.await?.state.get();
    tokio::time::sleep(Duration::from_millis(200)).await;
    CHILD_DONE.store(value, Ordering::SeqCst);
    Ok(Vc::cell(()))
}
