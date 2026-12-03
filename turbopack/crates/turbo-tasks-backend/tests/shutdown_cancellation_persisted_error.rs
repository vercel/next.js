#![feature(arbitrary_self_types)]
#![feature(arbitrary_self_types_pointers)]
#![allow(clippy::needless_return)] // tokio macro-generated code doesn't respect this

//! Regression tests for a reader that observes a task canceled by shutdown.
//!
//! The reader fails with an error in the shutting-down session, and that error is persisted. The
//! canceled task re-executes in the next session, which must invalidate the reader so the error is
//! not replayed from the cache in every later session.

mod util;

use std::{
    future::poll_fn,
    pin::pin,
    sync::{
        Arc, LazyLock,
        atomic::{AtomicBool, AtomicUsize, Ordering},
    },
    task::Poll,
    time::Duration,
};

use anyhow::Result;
use tokio::sync::Barrier;
use turbo_tasks::{ReadRef, ResolvedVc, State, TurboTasks, Vc};
use turbo_tasks_backend::TurboTasksBackend;
use turbo_tasks_hash::{DeterministicHash, DeterministicHasher};

use crate::util::{create_tt, reopen_tt_with_gc};

type Tt = Arc<TurboTasks<TurboTasksBackend>>;

/// Runs `read` in its own `run_once`, parks it at `parked`, starts shutting down, and then
/// releases it via `released`, so tasks it schedules afterwards are dispatched into a stopping
/// backend and canceled. Returns the result of `read` once shutdown has finished.
async fn read_during_shutdown<F>(
    tt: Tt,
    parked: &'static Barrier,
    released: &'static Barrier,
    read: F,
) -> Result<u32, String>
where
    F: Future<Output = Result<u32, String>> + Send + 'static,
{
    let tt_reader = tt.clone();
    let reader = tokio::spawn(async move {
        turbo_tasks::run_once(tt_reader, async move { Ok(read.await) })
            .await
            .unwrap()
    });
    parked.wait().await;
    // The first poll of `stop_and_wait` sets `stopped` and then waits for the parked reader to
    // finish, so once it returns `Pending`, tasks scheduled by the reader are canceled.
    let mut stop = pin!(tt.stop_and_wait());
    assert!(
        poll_fn(|cx| Poll::Ready(stop.as_mut().poll(cx)))
            .await
            .is_pending(),
        "stop_and_wait must wait for the parked reader"
    );
    released.wait().await;
    stop.await;
    reader.await.unwrap()
}

async fn read_in_new_session<F>(tt: Tt, read: F) -> Result<u32, String>
where
    F: Future<Output = Result<u32, String>> + Send + 'static,
{
    let result = turbo_tasks::run_once(tt.clone(), async move { Ok(read.await) })
        .await
        .unwrap();
    tt.stop_and_wait().await;
    result
}

fn format_result(result: Result<ReadRef<u32>>) -> Result<u32, String> {
    result.map(|v| *v).map_err(|e| format!("{e:#}"))
}

/// Bounds a whole test, so that a regression (e.g. a hanging `stop_and_wait`) fails it instead of
/// hanging the test suite.
async fn with_timeout(test: impl Future<Output = ()>) {
    tokio::time::timeout(Duration::from_secs(60), test)
        .await
        .expect("the test timed out")
}

// ---------------------------------------------------------------------------------------------
// Reading the output of a canceled task
// ---------------------------------------------------------------------------------------------

static OUTPUT_PARKED: LazyLock<Barrier> = LazyLock::new(|| Barrier::new(2));
static OUTPUT_RELEASED: LazyLock<Barrier> = LazyLock::new(|| Barrier::new(2));
static OUTPUT_SHUTTING_DOWN: AtomicBool = AtomicBool::new(true);
static OUTPUT_READER_RUNS: AtomicUsize = AtomicUsize::new(0);

#[turbo_tasks::function(operation, root)]
fn output_child_operation() -> Vc<u32> {
    Vc::cell(42)
}

/// Reads a root operation strongly consistently, like `ModuleGraph::from_graphs`.
#[turbo_tasks::function(operation)]
async fn output_reader_operation() -> Result<Vc<u32>> {
    OUTPUT_READER_RUNS.fetch_add(1, Ordering::SeqCst);
    if OUTPUT_SHUTTING_DOWN.load(Ordering::SeqCst) {
        OUTPUT_PARKED.wait().await;
        OUTPUT_RELEASED.wait().await;
    }
    Ok(Vc::cell(
        *output_child_operation().read_strongly_consistent().await?,
    ))
}

#[turbo_tasks::function(operation, root)]
async fn output_top_operation() -> Result<Vc<u32>> {
    Ok(Vc::cell(*output_reader_operation().connect().await?))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn canceled_output_read_is_not_replayed_next_session() {
    with_timeout(async {
        let (tt, dir) = create_tt("canceled_output_read_is_not_replayed_next_session");

        let session1 = read_during_shutdown(tt, &OUTPUT_PARKED, &OUTPUT_RELEASED, async {
            format_result(output_top_operation().read_strongly_consistent().await)
        })
        .await;
        assert!(
            session1.as_ref().is_err_and(|e| e.contains("canceled")),
            "expected the read to fail with a cancellation error, got {session1:?}"
        );

        OUTPUT_SHUTTING_DOWN.store(false, Ordering::SeqCst);
        OUTPUT_READER_RUNS.store(0, Ordering::SeqCst);
        let session2 = read_in_new_session(reopen_tt_with_gc(&dir), async {
            format_result(output_top_operation().read_strongly_consistent().await)
        })
        .await;
        assert_eq!(
            session2,
            Ok(42),
            "the error from the canceled read was replayed from the cache"
        );
        assert_eq!(OUTPUT_READER_RUNS.load(Ordering::SeqCst), 1);
    })
    .await
}

// ---------------------------------------------------------------------------------------------
// Reading a cell of a canceled task
// ---------------------------------------------------------------------------------------------

/// Per-test synchronization for the cell tests, which run in parallel.
struct CellTestState {
    parked: LazyLock<Barrier>,
    released: LazyLock<Barrier>,
    shutting_down: AtomicBool,
    reader_runs: AtomicUsize,
}

impl CellTestState {
    const fn new() -> Self {
        Self {
            parked: LazyLock::new(|| Barrier::new(2)),
            released: LazyLock::new(|| Barrier::new(2)),
            shutting_down: AtomicBool::new(false),
            reader_runs: AtomicUsize::new(0),
        }
    }
}

static MUTABLE_CELL_TEST: CellTestState = CellTestState::new();
static IMMUTABLE_CELL_TEST: CellTestState = CellTestState::new();
static HASHED_CELL_TEST: CellTestState = CellTestState::new();

fn cell_test_state(immutable: bool) -> &'static CellTestState {
    if immutable {
        &IMMUTABLE_CELL_TEST
    } else {
        &MUTABLE_CELL_TEST
    }
}

/// Not serializable, so a restored task has no content for this cell and must be recomputed when
/// it is read.
#[turbo_tasks::value(serialization = "skip")]
struct NotPersisted(u32);

#[turbo_tasks::value]
struct MutableInput {
    state: State<u32>,
}

#[turbo_tasks::function(operation, root)]
fn cell_input_operation() -> Vc<MutableInput> {
    MutableInput {
        state: State::new(42),
    }
    .cell()
}

/// Depends on a `State`, so it isn't immutable.
#[turbo_tasks::function]
async fn mutable_cell_child(input: ResolvedVc<MutableInput>) -> Result<Vc<NotPersisted>> {
    Ok(NotPersisted(*input.await?.state.get()).cell())
}

/// Has no dependencies, so it becomes immutable. Readers of immutable tasks normally don't record
/// dependencies on them, as immutable tasks can never be invalidated.
#[turbo_tasks::function]
fn immutable_cell_child() -> Vc<NotPersisted> {
    NotPersisted(42).cell()
}

#[turbo_tasks::function(operation, root)]
async fn cell_child_operation(immutable: bool) -> Result<Vc<NotPersisted>> {
    Ok(if immutable {
        immutable_cell_child()
    } else {
        let input = cell_input_operation().connect().to_resolved().await?;
        mutable_cell_child(*input)
    })
}

#[turbo_tasks::function(operation, root)]
async fn cell_warmup_operation(immutable: bool) -> Result<Vc<u32>> {
    Ok(Vc::cell(cell_child_operation(immutable).connect().await?.0))
}

/// Only reads the cell of the child through the passed-in reference, without reading the output
/// of the child (which would record an output dependency). The cell is restored without content,
/// so the read has to schedule a recomputation — which shutdown cancels.
#[turbo_tasks::function(operation, root)]
async fn cell_reader_operation(
    child: ResolvedVc<NotPersisted>,
    immutable: bool,
) -> Result<Vc<u32>> {
    let state = cell_test_state(immutable);
    state.reader_runs.fetch_add(1, Ordering::SeqCst);
    if state.shutting_down.load(Ordering::SeqCst) {
        state.parked.wait().await;
        state.released.wait().await;
    }
    Ok(Vc::cell(child.await?.0))
}

async fn read_cell(immutable: bool) -> Result<u32, String> {
    let child = cell_child_operation(immutable)
        .resolve()
        .strongly_consistent()
        .await
        .map_err(|e| format!("{e:#}"))?;
    format_result(
        cell_reader_operation(child, immutable)
            .read_strongly_consistent()
            .await,
    )
}

async fn canceled_cell_read_is_not_replayed_next_session(name: &str, immutable: bool) {
    let state = cell_test_state(immutable);
    let (tt, dir) = create_tt(name);

    // Session 0: compute the child, so the next sessions restore it with a cell whose content
    // isn't persisted.
    let session0 = read_in_new_session(tt, async move {
        format_result(
            cell_warmup_operation(immutable)
                .read_strongly_consistent()
                .await,
        )
    })
    .await;
    assert_eq!(session0, Ok(42));

    // Session 1: the reader runs for the first time and is shut down while reading the cell.
    state.shutting_down.store(true, Ordering::SeqCst);
    let session1 = read_during_shutdown(
        reopen_tt_with_gc(&dir),
        &state.parked,
        &state.released,
        read_cell(immutable),
    )
    .await;
    assert!(
        session1.as_ref().is_err_and(|e| e.contains("canceled")),
        "expected the read to fail with a cancellation error, got {session1:?}"
    );

    state.shutting_down.store(false, Ordering::SeqCst);
    state.reader_runs.store(0, Ordering::SeqCst);
    let session2 = read_in_new_session(reopen_tt_with_gc(&dir), read_cell(immutable)).await;
    assert_eq!(
        session2,
        Ok(42),
        "the error from the canceled read was replayed from the cache"
    );
    assert_eq!(state.reader_runs.load(Ordering::SeqCst), 1);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn canceled_cell_read_of_mutable_task_is_not_replayed_next_session() {
    with_timeout(canceled_cell_read_is_not_replayed_next_session(
        "canceled_cell_read_of_mutable_task_is_not_replayed_next_session",
        false,
    ))
    .await
}

#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn canceled_cell_read_of_immutable_task_is_not_replayed_next_session() {
    with_timeout(canceled_cell_read_is_not_replayed_next_session(
        "canceled_cell_read_of_immutable_task_is_not_replayed_next_session",
        true,
    ))
    .await
}

// ---------------------------------------------------------------------------------------------
// Reading a hash-only cell of a canceled task
// ---------------------------------------------------------------------------------------------

/// Only a hash of the content is persisted. When the recomputed content has the same hash,
/// readers of the cell are not invalidated.
#[turbo_tasks::value(serialization = "hash", eq = "manual", hash = "manual")]
#[derive(Debug, PartialEq, Eq)]
struct HashOnly(u32);

impl DeterministicHash for HashOnly {
    fn deterministic_hash<H: DeterministicHasher>(&self, state: &mut H) {
        self.0.deterministic_hash(state);
    }
}

#[turbo_tasks::function]
async fn hashed_cell_child(input: ResolvedVc<MutableInput>) -> Result<Vc<HashOnly>> {
    Ok(HashOnly(*input.await?.state.get()).cell())
}

#[turbo_tasks::function(operation, root)]
async fn hashed_cell_child_operation() -> Result<Vc<HashOnly>> {
    let input = cell_input_operation().connect().to_resolved().await?;
    Ok(hashed_cell_child(*input))
}

#[turbo_tasks::function(operation, root)]
async fn hashed_cell_warmup_operation() -> Result<Vc<u32>> {
    Ok(Vc::cell(hashed_cell_child_operation().connect().await?.0))
}

/// Like `cell_reader_operation`, for a hash-only cell.
#[turbo_tasks::function(operation, root)]
async fn hashed_cell_reader_operation(child: ResolvedVc<HashOnly>) -> Result<Vc<u32>> {
    let state = &HASHED_CELL_TEST;
    state.reader_runs.fetch_add(1, Ordering::SeqCst);
    if state.shutting_down.load(Ordering::SeqCst) {
        state.parked.wait().await;
        state.released.wait().await;
    }
    Ok(Vc::cell(child.await?.0))
}

async fn read_hashed_cell() -> Result<u32, String> {
    let child = hashed_cell_child_operation()
        .resolve()
        .strongly_consistent()
        .await
        .map_err(|e| format!("{e:#}"))?;
    format_result(
        hashed_cell_reader_operation(child)
            .read_strongly_consistent()
            .await,
    )
}

/// The recomputed content has the same hash as the persisted one, so the cell itself doesn't
/// change. The reader must still be invalidated, as it only has an error from the cancellation.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn canceled_hash_only_cell_read_is_not_replayed_next_session() {
    with_timeout(async {
        let state = &HASHED_CELL_TEST;
        let (tt, dir) = create_tt("canceled_hash_only_cell_read_is_not_replayed_next_session");

        let session0 = read_in_new_session(tt, async {
            format_result(
                hashed_cell_warmup_operation()
                    .read_strongly_consistent()
                    .await,
            )
        })
        .await;
        assert_eq!(session0, Ok(42));

        state.shutting_down.store(true, Ordering::SeqCst);
        let session1 = read_during_shutdown(
            reopen_tt_with_gc(&dir),
            &state.parked,
            &state.released,
            read_hashed_cell(),
        )
        .await;
        assert!(
            session1.as_ref().is_err_and(|e| e.contains("canceled")),
            "expected the read to fail with a cancellation error, got {session1:?}"
        );

        state.shutting_down.store(false, Ordering::SeqCst);
        state.reader_runs.store(0, Ordering::SeqCst);
        let session2 = read_in_new_session(reopen_tt_with_gc(&dir), read_hashed_cell()).await;
        assert_eq!(
            session2,
            Ok(42),
            "the error from the canceled read was replayed from the cache"
        );
        assert_eq!(state.reader_runs.load(Ordering::SeqCst), 1);
    })
    .await
}
