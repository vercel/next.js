#![feature(arbitrary_self_types)]
#![feature(arbitrary_self_types_pointers)]
#![allow(clippy::needless_return)] // tokio macro-generated code doesn't respect this

//! When the output of a task changes, its dependents are handed to the scheduler only after their
//! new dirty state has been propagated to the aggregating uppers. A dependent that starts early
//! must not observe an aggregating task as clean while another dependent of the same output change
//! is about to recompute below it.

use std::{
    sync::atomic::{AtomicU32, Ordering},
    time::Duration,
};

use anyhow::Result;
use turbo_tasks::{NonLocalValue, ResolvedVc, State, TransientInstance, TurboTasks, Vc};
use turbo_tasks_backend::{BackendOptions, TurboTasksBackend, noop_backing_storage};

#[derive(Default, NonLocalValue)]
struct Observations {
    /// The source value the last execution of `slow_child` finished with.
    child_done: AtomicU32,
}

#[turbo_tasks::value]
struct ReaderResult {
    stale_child: bool,
    source: u32,
}

#[turbo_tasks::value]
struct ReadersResult {
    stale_children: u32,
    current_sources: u32,
}

/// Below `DEPENDENT_TASKS_DIRTY_PARALLELIZATION_THRESHOLD`: the dependents of the output change are
/// invalidated sequentially.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn output_change_sequential() {
    run_test(2_000).await
}

/// Above `DEPENDENT_TASKS_DIRTY_PARALLELIZATION_THRESHOLD`: the dependents of the output change are
/// invalidated in parallel chunks. Nothing may be handed to the scheduler before every chunk has
/// propagated its dirty state.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn output_change_parallel() {
    run_test(12_000).await
}

async fn run_test(readers: u32) {
    // Without active tracking every invalidated task is scheduled right away, so the readers start
    // while the output change is still being processed.
    let tt = TurboTasks::new(TurboTasksBackend::new(
        BackendOptions {
            active_tracking: false,
            ..Default::default()
        },
        noop_backing_storage(),
    ));
    tt.run_once(test_body(readers)).await.unwrap();
    tt.stop_and_wait().await;
}

async fn test_body(readers: u32) -> Result<()> {
    let observations = TransientInstance::new(Observations::default());
    let holder_op = make_holder_operation();
    let holder = holder_op.resolve().strongly_consistent().await?;
    let state = holder_op.read_strongly_consistent().await?;
    let result = readers_operation(holder, observations.clone(), readers)
        .read_strongly_consistent()
        .await?;
    assert_eq!(result.stale_children, 0);
    assert_eq!(result.current_sources, readers);
    for value in 1..=3 {
        // Only `source` reads the state. Its new output invalidates `slow_child` and all readers
        // in one output change.
        state.state.set(value);
        let result = readers_operation(holder, observations.clone(), readers)
            .read_strongly_consistent()
            .await?;
        assert_eq!(
            result.stale_children, 0,
            "readers observed `outer_operation` before `slow_child` was dirty in it"
        );
        assert_eq!(
            result.current_sources, readers,
            "every reader must recompute after the output change"
        );
        assert_eq!(observations.child_done.load(Ordering::SeqCst), value);
    }
    Ok(())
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

/// The only reader of the state. It returns the output of another task for every value, so a
/// state change changes its output (not only a cell) and invalidates its output dependents.
#[turbo_tasks::function]
async fn source(holder: Vc<Holder>) -> Result<Vc<u32>> {
    Ok(value(holder.await?.state.get()))
}

#[turbo_tasks::function]
fn value(value: u32) -> Vc<u32> {
    Vc::cell(value)
}

/// An aggregating task (roots are aggregating) that only depends on the unchanging output of
/// `slow_child`, so it stays clean while `slow_child` recomputes.
#[turbo_tasks::function(operation, root)]
async fn outer_operation(
    holder: ResolvedVc<Holder>,
    observations: TransientInstance<Observations>,
) -> Result<Vc<()>> {
    slow_child(*holder, observations).await?;
    Ok(Vc::cell(()))
}

/// A dependent of `source` below `outer_operation`.
#[turbo_tasks::function]
async fn slow_child(
    holder: Vc<Holder>,
    observations: TransientInstance<Observations>,
) -> Result<Vc<()>> {
    let value = *source(holder).await?;
    tokio::time::sleep(Duration::from_millis(100)).await;
    observations.child_done.store(value, Ordering::SeqCst);
    Ok(Vc::cell(()))
}

/// Returns how many readers observed a stale `slow_child`, and how many read the current source.
#[turbo_tasks::function(operation, root)]
async fn readers_operation(
    holder: ResolvedVc<Holder>,
    observations: TransientInstance<Observations>,
    count: u32,
) -> Result<Vc<ReadersResult>> {
    let current = *source(*holder).await?;
    let mut stale_children = 0;
    let mut current_sources = 0;
    for index in 0..count {
        let result = reader(*holder, observations.clone(), index).await?;
        stale_children += u32::from(result.stale_child);
        current_sources += u32::from(result.source == current);
    }
    Ok(ReadersResult {
        stale_children,
        current_sources,
    }
    .cell())
}

/// A dependent of `source` that reads `outer_operation` eventually consistently. Reports whether
/// it observed `outer_operation` while `slow_child` had not yet finished with the new source value.
#[turbo_tasks::function]
async fn reader(
    holder: ResolvedVc<Holder>,
    observations: TransientInstance<Observations>,
    index: u32,
) -> Result<Vc<ReaderResult>> {
    let _ = index;
    // `outer_operation` is read before `source`: reading `source` first would wait for its
    // completion, which only finishes after the output change has been fully processed.
    outer_operation(holder, observations.clone())
        .connect()
        .await?;
    let child_done = observations.child_done.load(Ordering::SeqCst);
    let source = *source(*holder).await?;
    Ok(ReaderResult {
        stale_child: child_done != source,
        source,
    }
    .cell())
}
