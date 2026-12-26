#![feature(arbitrary_self_types)]
#![feature(arbitrary_self_types_pointers)]
#![allow(clippy::needless_return)] // tokio macro-generated code doesn't respect this

//! Changes of a `State` must be consistent with the tasks reading it: in every persisted snapshot,
//! and for the dependents of a task that reads the `State` while it changes. The latter applies to
//! `TransientState` too.

mod util;

use std::{
    fs,
    future::Future,
    panic::{AssertUnwindSafe, catch_unwind},
    path::Path,
    sync::{
        Arc,
        atomic::{AtomicU32, Ordering},
    },
};

use anyhow::Result;
use tokio::{runtime::Handle, sync::Semaphore, task::block_in_place};
use turbo_tasks::{ResolvedVc, State, TransientInstance, TransientState, TurboTasks, Vc};
use turbo_tasks_backend::TurboTasksBackend;

use crate::util::{create_persistence_dir, reopen_tt_with_gc};

type Tt = Arc<TurboTasks<TurboTasksBackend>>;

/// Controls the readers of one test. Tests run in parallel, so each one has its own.
struct Gate {
    /// The number of started reader executions.
    executions: AtomicU32,
    /// The reader execution with this number (starting at 1) pauses before it completes.
    pause_execution: AtomicU32,
    /// Gets a permit when a reader is paused.
    paused: Semaphore,
    /// A paused reader waits for a permit.
    resume: Semaphore,
}

impl Gate {
    const fn new() -> Self {
        Self {
            executions: AtomicU32::new(0),
            pause_execution: AtomicU32::new(0),
            paused: Semaphore::const_new(0),
            resume: Semaphore::const_new(0),
        }
    }

    fn executions(&self) -> u32 {
        self.executions.load(Ordering::SeqCst)
    }

    fn pause_next_execution(&self) {
        self.pause_execution
            .store(self.executions() + 1, Ordering::SeqCst);
    }

    async fn pause_if_requested(&self, execution: u32) -> Result<()> {
        if self.pause_execution.load(Ordering::SeqCst) == execution {
            self.paused.add_permits(1);
            self.resume.acquire().await?.forget();
        }
        Ok(())
    }
}

const FIRST_EXECUTION: u32 = 0;
const RECOMPUTATION: u32 = 1;
const CHANGE_AFTER_CAPTURE: u32 = 2;
const CHANGE_BEFORE_CAPTURE: u32 = 3;
const READ_DURING_CHANGE: u32 = 4;
const SNAPSHOT_DURING_CHANGE: u32 = 5;
const OVERLAPPING_CHANGES: u32 = 6;
const PANICKING_CHANGE: u32 = 7;
const EQUAL_VALUE: u32 = 8;
const TRANSIENT_READ_DURING_CHANGE: u32 = 9;
const PANICKING_PERSISTED_CHANGE: u32 = 10;
static GATES: [Gate; 11] = [const { Gate::new() }; 11];

#[turbo_tasks::value(evict = "never")]
struct Input {
    state: State<u32>,
}

#[turbo_tasks::value]
struct Persisted(u32);

/// Not persisted, so the content can be dropped to make its task recompute.
#[turbo_tasks::value(serialization = "skip")]
struct Skipped(u32);

#[turbo_tasks::function(operation, root)]
fn create_input(_test: u32) -> Vc<Input> {
    Input {
        state: State::new(0),
    }
    .cell()
}

/// Reads the `State` into a persisted cell.
#[turbo_tasks::function(operation, root)]
async fn read_persisted(input: ResolvedVc<Input>, test: u32) -> Result<Vc<Persisted>> {
    let gate = &GATES[test as usize];
    let execution = gate.executions.fetch_add(1, Ordering::SeqCst) + 1;
    let value = input.await?.state.get();
    let cell = Persisted(value).cell();
    gate.pause_if_requested(execution).await?;
    Ok(cell)
}

/// Reads the `State` into a cell that is not persisted.
#[turbo_tasks::function]
async fn read_skipped(input: ResolvedVc<Input>, test: u32) -> Result<Vc<Skipped>> {
    let gate = &GATES[test as usize];
    let execution = gate.executions.fetch_add(1, Ordering::SeqCst) + 1;
    let value = input.await?.state.get();
    // Persisted together with the task while it's still running.
    let _ = Persisted(value).cell();
    let cell = Skipped(value).cell();
    gate.pause_if_requested(execution).await?;
    Ok(cell)
}

/// Depends on the cell of `read_skipped`. Every `nonce` is a separate task.
#[turbo_tasks::function(operation, root)]
async fn dependent(input: ResolvedVc<Input>, test: u32, nonce: u32) -> Result<Vc<Persisted>> {
    let _ = nonce;
    Ok(Persisted(read_skipped(*input, test).await?.0).cell())
}

#[turbo_tasks::function(operation, root)]
async fn drop_skipped(input: ResolvedVc<Input>, test: u32) -> Result<Vc<()>> {
    read_skipped(*input, test).drop_content_hint().await?;
    Ok(Vc::cell(()))
}

#[turbo_tasks::value(serialization = "skip", evict = "never")]
struct TransientInput {
    state: TransientState<u32>,
}

#[turbo_tasks::function(operation, root)]
fn create_transient_input(_test: u32) -> Vc<TransientInput> {
    TransientInput {
        state: TransientState::new(0),
    }
    .cell()
}

/// Reads the `TransientState` into a cell that is not persisted.
///
/// `offset` makes this a transient task. A `session_dependent` task may read the state too, but it
/// always counts as dirty, so it notifies its dependents even when it only recomputes a cell.
#[turbo_tasks::function]
async fn read_transient(
    input: ResolvedVc<TransientInput>,
    test: u32,
    offset: TransientInstance<u32>,
) -> Result<Vc<Skipped>> {
    GATES[test as usize]
        .executions
        .fetch_add(1, Ordering::SeqCst);
    let value = *input.await?.state.get();
    Ok(Skipped(value + *offset).cell())
}

/// Depends on the cell of `read_transient`. Every `nonce` is a separate task.
#[turbo_tasks::function(operation, root)]
async fn transient_dependent(
    input: ResolvedVc<TransientInput>,
    test: u32,
    offset: TransientInstance<u32>,
    nonce: u32,
) -> Result<Vc<Persisted>> {
    let _ = nonce;
    Ok(Persisted(read_transient(*input, test, offset).await?.0).cell())
}

#[turbo_tasks::function(operation, root)]
async fn drop_transient(
    input: ResolvedVc<TransientInput>,
    test: u32,
    offset: TransientInstance<u32>,
) -> Result<Vc<()>> {
    read_transient(*input, test, offset)
        .drop_content_hint()
        .await?;
    Ok(Vc::cell(()))
}

async fn transient_result(tt: &Tt, test: u32, offset: &TransientInstance<u32>, nonce: u32) -> u32 {
    let offset = offset.clone();
    run(tt, async move {
        let input = create_transient_input(test)
            .resolve()
            .strongly_consistent()
            .await?;
        Ok(transient_dependent(input, test, offset, nonce)
            .read_strongly_consistent()
            .await?
            .0)
    })
    .await
}

async fn resolve_input(test: u32) -> Result<ResolvedVc<Input>> {
    create_input(test).resolve().strongly_consistent().await
}

async fn run<T: Send + 'static>(
    tt: &Tt,
    future: impl Future<Output = Result<T>> + Send + 'static,
) -> T {
    turbo_tasks::run_once(tt.clone(), future).await.unwrap()
}

/// [`run`] for the synchronous test hooks.
fn run_blocking<T: Send + 'static>(
    tt: &Tt,
    future: impl Future<Output = Result<T>> + Send + 'static,
) -> T {
    block_in_place(|| Handle::current().block_on(run(tt, future)))
}

async fn state_value(tt: &Tt, test: u32) -> u32 {
    run(tt, async move {
        let input = create_input(test).read_strongly_consistent().await?;
        Ok(input.state.get_untracked())
    })
    .await
}

async fn set_state(tt: &Tt, test: u32, value: u32) {
    run(tt, async move {
        let input = create_input(test).read_strongly_consistent().await?;
        input.state.set(value);
        Ok(())
    })
    .await
}

async fn persisted_result(tt: &Tt, test: u32) -> u32 {
    run(tt, async move {
        let input = resolve_input(test).await?;
        Ok(read_persisted(input, test)
            .read_strongly_consistent()
            .await?
            .0)
    })
    .await
}

async fn dependent_result(tt: &Tt, test: u32, nonce: u32) -> u32 {
    run(tt, async move {
        let input = resolve_input(test).await?;
        Ok(dependent(input, test, nonce)
            .read_strongly_consistent()
            .await?
            .0)
    })
    .await
}

async fn drop_skipped_content(tt: &Tt, test: u32) {
    run(tt, async move {
        let input = resolve_input(test).await?;
        drop_skipped(input, test).read_strongly_consistent().await?;
        Ok(())
    })
    .await
}

fn copy_dir(from: &Path, to: &Path) {
    fs::create_dir_all(to).unwrap();
    for entry in fs::read_dir(from).unwrap() {
        let entry = entry.unwrap();
        let target = to.join(entry.file_name());
        if entry.file_type().unwrap().is_dir() {
            copy_dir(&entry.path(), &target);
        } else {
            fs::copy(entry.path(), target).unwrap();
        }
    }
}

/// Takes a snapshot, calling `after_capture` before it is encoded, and returns a copy of the
/// persistent cache. Opening the copy simulates a crash right after the snapshot: it doesn't
/// contain what the current session persists later, including on shutdown.
fn snapshot(
    tt: &Tt,
    dir: &tempfile::TempDir,
    name: &str,
    after_capture: impl FnOnce(),
) -> tempfile::TempDir {
    let outcome = tt
        .backend()
        .snapshot_and_evict_with_hook_for_testing(tt, after_capture);
    assert!(outcome.had_new_data, "snapshot should have persisted data");
    let copy = create_persistence_dir(name);
    copy_dir(dir.path(), copy.path());
    copy
}

/// The first execution of a reader has written its cell, but has not completed.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn snapshot_during_first_execution_of_reader() {
    const TEST: u32 = FIRST_EXECUTION;
    let gate = &GATES[TEST as usize];
    let dir = create_persistence_dir("state_first_execution");
    let tt = reopen_tt_with_gc(&dir);

    gate.pause_next_execution();
    run(&tt, async move {
        let _ = read_persisted(resolve_input(TEST).await?, TEST).connect();
        gate.paused.acquire().await?.forget();
        Ok(())
    })
    .await;
    let crashed = snapshot(&tt, &dir, "state_first_execution_crashed", || {});
    gate.resume.add_permits(1);
    tt.stop_and_wait().await;

    let tt = reopen_tt_with_gc(&crashed);
    assert_eq!(persisted_result(&tt, TEST).await, 0);
    set_state(&tt, TEST, 1).await;
    assert_eq!(persisted_result(&tt, TEST).await, 1);
    tt.stop_and_wait().await;
}

/// A clean reader executes again to rebuild a missing cell. It has written its cells, but has not
/// completed.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn snapshot_during_recomputation_of_reader() {
    const TEST: u32 = RECOMPUTATION;
    let gate = &GATES[TEST as usize];
    let dir = create_persistence_dir("state_recomputation");
    let tt = reopen_tt_with_gc(&dir);

    assert_eq!(dependent_result(&tt, TEST, 0).await, 0);
    drop_skipped_content(&tt, TEST).await;
    gate.pause_next_execution();
    run(&tt, async move {
        let _ = dependent(resolve_input(TEST).await?, TEST, 1).connect();
        gate.paused.acquire().await?.forget();
        Ok(())
    })
    .await;
    let crashed = snapshot(&tt, &dir, "state_recomputation_crashed", || {});
    gate.resume.add_permits(1);
    tt.stop_and_wait().await;

    let tt = reopen_tt_with_gc(&crashed);
    assert_eq!(dependent_result(&tt, TEST, 0).await, 0);
    set_state(&tt, TEST, 1).await;
    assert_eq!(dependent_result(&tt, TEST, 0).await, 1);
    tt.stop_and_wait().await;
}

/// The `State` changes when a snapshot has captured it, but has not encoded it yet.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn change_after_capture() {
    const TEST: u32 = CHANGE_AFTER_CAPTURE;
    let gate = &GATES[TEST as usize];
    let dir = create_persistence_dir("state_after_capture");
    let tt = reopen_tt_with_gc(&dir);

    assert_eq!(persisted_result(&tt, TEST).await, 0);
    let crashed = snapshot(&tt, &dir, "state_after_capture_crashed", || {
        run_blocking(&tt, async move {
            let input = create_input(TEST).read_strongly_consistent().await?;
            input.state.set(1);
            Ok(())
        });
    });
    assert_eq!(persisted_result(&tt, TEST).await, 1);
    tt.stop_and_wait().await;

    let tt = reopen_tt_with_gc(&crashed);
    let executions = gate.executions();
    let state = state_value(&tt, TEST).await;
    let result = persisted_result(&tt, TEST).await;
    assert_eq!(
        (state, result),
        (0, 0),
        "the snapshot was captured before the change"
    );
    assert_eq!(
        gate.executions(),
        executions,
        "the reader must be reused, otherwise it hides an inconsistent snapshot"
    );
    set_state(&tt, TEST, 2).await;
    assert_eq!(persisted_result(&tt, TEST).await, 2);
    tt.stop_and_wait().await;
}

/// The `State` changes before a snapshot captures it.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn change_before_capture() {
    const TEST: u32 = CHANGE_BEFORE_CAPTURE;
    let dir = create_persistence_dir("state_before_capture");
    let tt = reopen_tt_with_gc(&dir);

    assert_eq!(persisted_result(&tt, TEST).await, 0);
    set_state(&tt, TEST, 1).await;
    let crashed = snapshot(&tt, &dir, "state_before_capture_crashed", || {});
    tt.stop_and_wait().await;

    let tt = reopen_tt_with_gc(&crashed);
    assert_eq!(state_value(&tt, TEST).await, 1);
    assert_eq!(persisted_result(&tt, TEST).await, 1);
    set_state(&tt, TEST, 2).await;
    assert_eq!(persisted_result(&tt, TEST).await, 2);
    tt.stop_and_wait().await;
}

/// A clean reader recomputes a missing cell from the new value of a `State` that has not
/// invalidated the reader yet.
///
/// `verify_determinism` executes a task again when its dirty state changed during the execution,
/// which happens to the reader until the change is finished. Here the change waits for the reader,
/// so this would never end.
#[cfg_attr(
    feature = "verify_determinism",
    ignore = "the change waits for a reader that is executed again until the change is finished"
)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn recomputation_reads_state_during_change() {
    const TEST: u32 = READ_DURING_CHANGE;
    let gate = &GATES[TEST as usize];
    let dir = create_persistence_dir("state_during_change");
    let tt = reopen_tt_with_gc(&dir);

    assert_eq!(dependent_result(&tt, TEST, 0).await, 0);
    drop_skipped_content(&tt, TEST).await;
    let executions = gate.executions();

    let hook_tt = tt.clone();
    run(&tt, async move {
        let input = create_input(TEST).read_strongly_consistent().await?;
        input.state.set_with_hook_for_testing(1, || {
            // Reads the missing cell, which recomputes the reader.
            let value = run_blocking(&hook_tt, async move {
                let input = resolve_input(TEST).await?;
                Ok(dependent(input, TEST, 1)
                    .read_strongly_consistent()
                    .await?
                    .0)
            });
            assert_eq!(value, 1);
            assert!(gate.executions() > executions, "the reader must recompute");
        });
        Ok(())
    })
    .await;

    assert_eq!(dependent_result(&tt, TEST, 0).await, 1);
    tt.stop_and_wait().await;
}

/// A snapshot is requested when the value has changed, but the reader has not been invalidated yet.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn snapshot_requested_during_change() {
    const TEST: u32 = SNAPSHOT_DURING_CHANGE;
    let dir = create_persistence_dir("state_snapshot_during_change");
    let tt = reopen_tt_with_gc(&dir);
    assert_eq!(persisted_result(&tt, TEST).await, 0);

    let hook_tt = tt.clone();
    run(&tt, async move {
        let input = create_input(TEST).read_strongly_consistent().await?;
        input.state.set_with_hook_for_testing(1, || {
            assert!(
                !hook_tt.backend().try_snapshot_for_testing(&hook_tt),
                "a snapshot must not be captured in the middle of a change"
            );
        });
        Ok(())
    })
    .await;
    let crashed = snapshot(&tt, &dir, "state_snapshot_during_change_crashed", || {});
    tt.stop_and_wait().await;

    let tt = reopen_tt_with_gc(&crashed);
    assert_eq!(state_value(&tt, TEST).await, 1);
    assert_eq!(persisted_result(&tt, TEST).await, 1);
    tt.stop_and_wait().await;
}

/// A second change finishes while the first one has not invalidated the readers yet.
///
/// Ignored with `verify_determinism` for the same reason as
/// [`recomputation_reads_state_during_change`].
#[cfg_attr(
    feature = "verify_determinism",
    ignore = "the change waits for a reader that is executed again until the change is finished"
)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn recomputation_reads_state_during_overlapping_changes() {
    const TEST: u32 = OVERLAPPING_CHANGES;
    let gate = &GATES[TEST as usize];
    let dir = create_persistence_dir("state_overlapping_changes");
    let tt = reopen_tt_with_gc(&dir);

    assert_eq!(dependent_result(&tt, TEST, 0).await, 0);
    drop_skipped_content(&tt, TEST).await;
    let executions = gate.executions();

    let hook_tt = tt.clone();
    run(&tt, async move {
        let input = create_input(TEST).read_strongly_consistent().await?;
        input.state.set_with_hook_for_testing(1, || {
            // The first change has drained the invalidators, so this doesn't invalidate the reader.
            input.state.set(2);
            let value = run_blocking(&hook_tt, async move {
                let input = resolve_input(TEST).await?;
                Ok(dependent(input, TEST, 1)
                    .read_strongly_consistent()
                    .await?
                    .0)
            });
            assert_eq!(value, 2);
            assert!(gate.executions() > executions, "the reader must recompute");
        });
        Ok(())
    })
    .await;

    assert_eq!(dependent_result(&tt, TEST, 0).await, 2);
    tt.stop_and_wait().await;
}

/// A change of a `TransientState` that panics might have changed the value, so it must invalidate
/// the readers. It must not block later changes. A `State` can't be changed by a callback.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn panicking_change() {
    const TEST: u32 = PANICKING_CHANGE;
    let dir = create_persistence_dir("state_panicking_change");
    let tt = reopen_tt_with_gc(&dir);
    let offset = TransientInstance::new(0);
    assert_eq!(transient_result(&tt, TEST, &offset, 0).await, 0);

    run(&tt, async move {
        let input = create_transient_input(TEST)
            .read_strongly_consistent()
            .await?;
        let result = catch_unwind(AssertUnwindSafe(|| {
            input.state.update_conditionally(|value| {
                *value = 1;
                panic!("expected panic in a TransientState update")
            });
        }));
        assert!(result.is_err());
        assert!(
            !input.state.has_unfinished_changes_for_testing(),
            "the TransientState must not stay marked as changing"
        );
        Ok(())
    })
    .await;
    assert_eq!(transient_result(&tt, TEST, &offset, 0).await, 1);

    run(&tt, async move {
        let input = create_transient_input(TEST)
            .read_strongly_consistent()
            .await?;
        input.state.set(2);
        Ok(())
    })
    .await;
    assert_eq!(transient_result(&tt, TEST, &offset, 0).await, 2);
    tt.stop_and_wait().await;
}

/// A change of a `State` that panics after the value has changed must still invalidate the readers.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn panicking_change_of_persisted_state() {
    const TEST: u32 = PANICKING_PERSISTED_CHANGE;
    let dir = create_persistence_dir("state_panicking_persisted_change");
    let tt = reopen_tt_with_gc(&dir);
    assert_eq!(persisted_result(&tt, TEST).await, 0);

    run(&tt, async move {
        let input = create_input(TEST).read_strongly_consistent().await?;
        let result = catch_unwind(AssertUnwindSafe(|| {
            input
                .state
                .set_with_hook_for_testing(1, || panic!("expected panic in a State change"));
        }));
        assert!(result.is_err());
        Ok(())
    })
    .await;
    assert_eq!(persisted_result(&tt, TEST).await, 1);

    set_state(&tt, TEST, 2).await;
    assert_eq!(persisted_result(&tt, TEST).await, 2);
    tt.stop_and_wait().await;
}

/// [`recomputation_reads_state_during_change`] for a `TransientState`.
#[cfg_attr(
    feature = "verify_determinism",
    ignore = "the change waits for a reader that is executed again until the change is finished"
)]
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn recomputation_reads_transient_state_during_change() {
    const TEST: u32 = TRANSIENT_READ_DURING_CHANGE;
    let gate = &GATES[TEST as usize];
    let dir = create_persistence_dir("transient_state_during_change");
    let tt = reopen_tt_with_gc(&dir);
    let offset = TransientInstance::new(0);

    assert_eq!(transient_result(&tt, TEST, &offset, 0).await, 0);
    let drop_offset = offset.clone();
    run(&tt, async move {
        let input = create_transient_input(TEST)
            .resolve()
            .strongly_consistent()
            .await?;
        drop_transient(input, TEST, drop_offset)
            .read_strongly_consistent()
            .await?;
        Ok(())
    })
    .await;
    let executions = gate.executions();

    let hook_tt = tt.clone();
    let hook_offset = offset.clone();
    run(&tt, async move {
        let input = create_transient_input(TEST)
            .read_strongly_consistent()
            .await?;
        input.state.set_with_hook_for_testing(1, || {
            // Reads the missing cell, which recomputes the reader.
            let value = block_in_place(|| {
                Handle::current().block_on(transient_result(&hook_tt, TEST, &hook_offset, 1))
            });
            assert_eq!(value, 1);
            assert!(gate.executions() > executions, "the reader must recompute");
        });
        Ok(())
    })
    .await;

    assert_eq!(transient_result(&tt, TEST, &offset, 0).await, 1);
    tt.stop_and_wait().await;
}

/// Setting an equal value must not persist the `State` again.
#[tokio::test(flavor = "multi_thread", worker_threads = 4)]
async fn equal_value_is_not_persisted() {
    const TEST: u32 = EQUAL_VALUE;
    let dir = create_persistence_dir("state_equal_value");
    let tt = reopen_tt_with_gc(&dir);
    assert_eq!(persisted_result(&tt, TEST).await, 0);
    // The first use of `set_state` might create tasks, which are persisted by this snapshot.
    set_state(&tt, TEST, 0).await;
    snapshot(&tt, &dir, "state_equal_value_copy", || {});

    set_state(&tt, TEST, 0).await;
    let outcome = tt.backend().snapshot_and_evict_for_testing(&tt);
    assert!(!outcome.had_new_data, "an equal value must be a no-op");

    set_state(&tt, TEST, 1).await;
    let outcome = tt.backend().snapshot_and_evict_for_testing(&tt);
    assert!(outcome.had_new_data, "a new value must be persisted");
    tt.stop_and_wait().await;
}
