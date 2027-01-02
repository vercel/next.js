#![feature(arbitrary_self_types)]
#![allow(clippy::needless_return)] // tokio macro-generated code doesn't respect this

//! Regression tests for shutdown stranding a reader that waits on a task cancelled by shutdown:
//!
//! - a strongly consistent read whose task launches a child during shutdown, and
//! - an eventually consistent read of an already computed aggregating task, which waits until the
//!   aggregated subgraph is clean, while a dirty child of it is cancelled.

mod util;

use std::{
    future::IntoFuture,
    pin::pin,
    sync::{
        Arc, LazyLock,
        atomic::{AtomicBool, AtomicU32, Ordering},
    },
    time::Duration,
};

use anyhow::Result;
use tokio::sync::{Barrier, Notify};
use turbo_tasks::{ResolvedVc, State, TurboTasks, Vc};
use turbo_tasks_backend::TurboTasksBackend;

use crate::util::{create_tt, reopen_tt_with_gc};

/// Rendezvous between the task and the test: the task waits here, the test joins once it is ready
/// to shut down, and both proceed. Two barriers rather than one so the test can shut down
/// *between* them, which is what puts the child's dispatch after `stopped` is set.
static PARKED: LazyLock<Barrier> = LazyLock::new(|| Barrier::new(2));
static RELEASED: LazyLock<Barrier> = LazyLock::new(|| Barrier::new(2));

/// Launched only after shutdown has started, so it is cancelled before it executes.
#[turbo_tasks::function]
fn launched_during_shutdown() -> Vc<u32> {
    Vc::cell(42)
}

#[turbo_tasks::function(operation, root)]
async fn pauses_then_launches_a_child() -> Result<Vc<u32>> {
    PARKED.wait().await;
    RELEASED.wait().await;
    // Dispatched after `stopped` is set, so this child is cancelled rather than run. Reading it
    // must surface that rather than hang.
    Ok(Vc::cell(*launched_during_shutdown().await?))
}

/// A strongly consistent read whose task launches a child during shutdown.
///
/// The read is expected to fail — the child is cancelled. What must not happen is
/// `stop_and_wait` blocking forever on the reader's foreground job.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn shutdown_unblocks_read_of_canceled_child() {
    let (tt, _persistence_dir) = create_tt("shutdown_unblocks_read_of_canceled_child");

    let tt_reader: Arc<TurboTasks<TurboTasksBackend>> = tt.clone();
    let reader = tokio::spawn(async move {
        let _ = turbo_tasks::run_once(tt_reader.clone(), async move {
            // An error is the expected outcome once the child is cancelled; returning at all is
            // the property under test.
            let _ = pauses_then_launches_a_child()
                .read_strongly_consistent()
                .await;
            anyhow::Ok(())
        })
        .await;
    });

    // Wait for the task to park, so shutdown lands between its two barriers.
    PARKED.wait().await;

    let tt_stop = tt.clone();
    let stop = tokio::spawn(async move { tt_stop.stop_and_wait().await });
    // Let shutdown set `stopped` before releasing the task, so its child is dispatched into a
    // stopping backend. The task then runs to completion — turbo-tasks does not cancel a task
    // that is already executing — and only the cancelled child can strand the reader.
    tokio::time::sleep(Duration::from_millis(50)).await;
    RELEASED.wait().await;

    tokio::time::timeout(Duration::from_secs(30), stop)
        .await
        .expect("stop_and_wait hung: a cancelled task stranded a strongly consistent reader")
        .unwrap();

    tokio::time::timeout(Duration::from_secs(30), reader)
        .await
        .expect("the strongly consistent read never returned after shutdown")
        .unwrap();
}

/// Like [`PARKED`] and [`RELEASED`], for `gate_child`.
static GATE_PARKED: LazyLock<Barrier> = LazyLock::new(|| Barrier::new(2));
static GATE_RELEASED: LazyLock<Barrier> = LazyLock::new(|| Barrier::new(2));
/// Makes the next execution of `gate_child` park at the barriers.
static GATE_ARMED: AtomicBool = AtomicBool::new(false);
/// How often `canceled_child` executed, across both sessions.
static CANCELED_CHILD_RUNS: AtomicU32 = AtomicU32::new(0);
/// Notified by `reader_operation` once its read of the aggregate waits.
static READER_WAITING: Notify = Notify::const_new();

#[turbo_tasks::value]
struct Inputs {
    /// Read by `gate_child`; set to re-execute it.
    gate: State<u32>,
    /// Read by `canceled_child`; set by `gate_child` during shutdown.
    value: State<u32>,
}

#[turbo_tasks::function(operation, root)]
fn make_inputs_operation() -> Vc<Inputs> {
    Inputs {
        gate: State::new(0),
        value: State::new(1),
    }
    .cell()
}

/// An aggregating task (roots are aggregating). Its children's cells don't change while the test
/// waits, so it stays clean itself and only has dirty containers.
#[turbo_tasks::function(operation, root)]
async fn aggregate_operation(inputs: ResolvedVc<Inputs>) -> Result<Vc<u32>> {
    gate_child(*inputs).await?;
    Ok(Vc::cell(*canceled_child(*inputs).await?))
}

/// Keeps the aggregate's subgraph dirty while it is parked, and then invalidates `canceled_child`
/// after shutdown has started.
#[turbo_tasks::function]
async fn gate_child(inputs: Vc<Inputs>) -> Result<Vc<()>> {
    let inputs = inputs.await?;
    let _ = *inputs.gate.get();
    if GATE_ARMED.swap(false, Ordering::SeqCst) {
        GATE_PARKED.wait().await;
        GATE_RELEASED.wait().await;
        // `canceled_child` is scheduled after `stopped` is set, so it is cancelled, not run.
        inputs.value.set(2);
    }
    Ok(Vc::cell(()))
}

#[turbo_tasks::function]
async fn canceled_child(inputs: Vc<Inputs>) -> Result<Vc<u32>> {
    let value = *inputs.await?.value.get();
    CANCELED_CHILD_RUNS.fetch_add(1, Ordering::SeqCst);
    Ok(Vc::cell(value))
}

/// Reads `aggregate_operation` eventually consistently (top-level code can only read strongly
/// consistently), and notifies [`READER_WAITING`] once that read waits.
#[turbo_tasks::function(operation, root)]
async fn reader_operation(inputs: ResolvedVc<Inputs>) -> Result<Vc<u32>> {
    let mut read = pin!(aggregate_operation(inputs).connect().into_future());
    // The first poll reads the aggregate's output. It is computed and not in progress, so the read
    // is only pending because it waits for the aggregated subgraph to be clean.
    let first_poll = futures::poll!(read.as_mut());
    assert!(
        first_poll.is_pending(),
        "the read of the aggregate didn't wait for its dirty child"
    );
    READER_WAITING.notify_one();
    Ok(Vc::cell(*read.await?))
}

/// An eventually consistent read of an already computed aggregating task waits on the task's
/// "all clean" event while a child is dirty. When shutdown cancels that child, the cancellation
/// must make the subgraph clean for this session, so the reader returns and `stop_and_wait` does
/// not hang. The next session must re-execute the cancelled child rather than keep its
/// cancellation error.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn shutdown_unblocks_eventual_read_of_aggregate_with_canceled_child() {
    let (tt, persistence_dir) =
        create_tt("shutdown_unblocks_eventual_read_of_aggregate_with_canceled_child");

    let inputs = turbo_tasks::run_once(tt.clone(), async move {
        let inputs = make_inputs_operation()
            .resolve()
            .strongly_consistent()
            .await?;
        assert_eq!(
            *aggregate_operation(inputs)
                .read_strongly_consistent()
                .await?,
            1
        );
        anyhow::Ok(inputs)
    })
    .await
    .unwrap();
    assert_eq!(CANCELED_CHILD_RUNS.load(Ordering::SeqCst), 1);

    // Re-execute `gate_child`, which parks: the aggregate now has a dirty container.
    GATE_ARMED.store(true, Ordering::SeqCst);
    tokio::time::timeout(
        Duration::from_secs(30),
        turbo_tasks::run_once(tt.clone(), async move {
            make_inputs_operation()
                .read_strongly_consistent()
                .await?
                .gate
                .set(1);
            anyhow::Ok(())
        }),
    )
    .await
    .expect("setting the gate input never returned")
    .unwrap();
    tokio::time::timeout(Duration::from_secs(30), GATE_PARKED.wait())
        .await
        .expect("`gate_child` never parked");

    let tt_reader: Arc<TurboTasks<TurboTasksBackend>> = tt.clone();
    let reader = tokio::spawn(async move {
        turbo_tasks::run_once(tt_reader, async move {
            Ok(*reader_operation(inputs).read_strongly_consistent().await?)
        })
        .await
    });
    // The reader is subscribed to the aggregate's "all clean" event before shutdown starts.
    tokio::time::timeout(Duration::from_secs(30), READER_WAITING.notified())
        .await
        .expect("the reader never started waiting on the aggregate");

    let mut stop = pin!(tt.stop_and_wait());
    // `stop_and_wait` sets `stopped` before its first await, so the child that `gate_child`
    // invalidates after release is dispatched into a stopping backend and cancelled.
    assert!(
        futures::poll!(stop.as_mut()).is_pending(),
        "shutdown finished while the reader and `gate_child` were still running"
    );
    tokio::time::timeout(Duration::from_secs(30), GATE_RELEASED.wait())
        .await
        .expect("`gate_child` was not released");

    tokio::time::timeout(Duration::from_secs(30), stop)
        .await
        .expect("stop_and_wait hung: a cancelled child stranded a reader of its aggregate");
    let read = tokio::time::timeout(Duration::from_secs(30), reader)
        .await
        .expect("the read of the aggregate never returned after shutdown")
        .unwrap();
    // The value is the aggregate's output from before shutdown.
    assert_eq!(read.unwrap(), 1);
    assert_eq!(
        CANCELED_CHILD_RUNS.load(Ordering::SeqCst),
        1,
        "`canceled_child` ran during shutdown instead of being cancelled"
    );

    // The cancellation is transient: the next session re-executes the child and computes the value
    // from the current input.
    let tt = reopen_tt_with_gc(&persistence_dir);
    let value = tokio::time::timeout(
        Duration::from_secs(30),
        turbo_tasks::run_once(tt.clone(), async move {
            let inputs = make_inputs_operation()
                .resolve()
                .strongly_consistent()
                .await?;
            Ok(*aggregate_operation(inputs)
                .read_strongly_consistent()
                .await?)
        }),
    )
    .await
    .expect("the read after reopening the persistent cache never returned")
    .expect("the cancellation in the previous session poisoned the aggregate");
    assert_eq!(value, 2);
    assert_eq!(CANCELED_CHILD_RUNS.load(Ordering::SeqCst), 2);
    tokio::time::timeout(Duration::from_secs(30), tt.stop_and_wait())
        .await
        .expect("stop_and_wait hung after reopening the persistent cache");
}
