#![feature(arbitrary_self_types)]
#![feature(arbitrary_self_types_pointers)]
#![allow(clippy::needless_return)] // tokio macro-generated code doesn't respect this

//! A task that reads a `State` while a snapshot is taken must still be invalidated by later changes
//! of the `State`, both in the same session and after a restart from the persistent cache.

mod util;

use std::sync::atomic::{AtomicU32, Ordering};

use anyhow::Result;
use tokio::sync::Semaphore;
use turbo_tasks::{ResolvedVc, State, Vc};

use crate::util::{create_persistence_dir, reopen_tt_with_gc};

/// Controls one test's `read_state` execution. Tests run in parallel, so each one has its own.
struct Gate {
    /// Gets a permit when `read_state` holds the `Input`, but has not called `State::get` yet.
    holds_input: Semaphore,
    /// `read_state` waits for a permit before it calls `State::get`.
    allow_get: Semaphore,
    /// The number of completed `read_state` executions.
    executions: AtomicU32,
}

impl Gate {
    const fn new() -> Self {
        Self {
            holds_input: Semaphore::const_new(0),
            allow_get: Semaphore::const_new(0),
            executions: AtomicU32::new(0),
        }
    }
}

const SAME_SESSION: u32 = 0;
const RESTART: u32 = 1;
static GATES: [Gate; 2] = [const { Gate::new() }; 2];

#[turbo_tasks::value(evict = "never")]
struct Input {
    state: State<u32>,
}

#[turbo_tasks::value(transparent)]
struct Value(u32);

#[turbo_tasks::function(operation, root)]
fn create_input(_test: u32) -> Vc<Input> {
    Input {
        state: State::new(0),
    }
    .cell()
}

#[turbo_tasks::function(operation, root)]
async fn read_state(input: ResolvedVc<Input>, test: u32) -> Result<Vc<Value>> {
    let gate = &GATES[test as usize];
    let input = input.await?;
    gate.holds_input.add_permits(1);
    let _permit = gate.allow_get.acquire().await?;
    let value = input.state.get();
    gate.executions.fetch_add(1, Ordering::SeqCst);
    Ok(Vc::cell(value))
}

/// `State::get` registers `read_state` only after the snapshot has persisted the `State`.
async fn state_change_invalidates_reader(test: u32, name: &str, restart: bool) {
    let gate = &GATES[test as usize];
    let dir = create_persistence_dir(name);
    let mut tt = reopen_tt_with_gc(&dir);

    turbo_tasks::run_once(tt.clone(), async move {
        let input = create_input(test).resolve().strongly_consistent().await?;
        let _ = read_state(input, test).connect();
        gate.holds_input.acquire().await?.forget();
        anyhow::Ok(())
    })
    .await
    .unwrap();

    let outcome = tt.backend().snapshot_and_evict_for_testing(&tt);
    assert!(outcome.had_new_data, "snapshot should have persisted data");
    assert_eq!(gate.executions.load(Ordering::SeqCst), 0);
    gate.allow_get.add_permits(1);

    turbo_tasks::run_once(tt.clone(), async move {
        let input = create_input(test).resolve().strongly_consistent().await?;
        assert_eq!(
            *read_state(input, test).read_strongly_consistent().await?,
            0
        );
        anyhow::Ok(())
    })
    .await
    .unwrap();
    // Not necessarily one: `verify_determinism` executes tasks again.
    let executions = gate.executions.load(Ordering::SeqCst);
    assert!(executions > 0, "read_state must have been executed");

    if restart {
        tt.stop_and_wait().await;
        drop(tt);
        tt = reopen_tt_with_gc(&dir);
    }

    let result = turbo_tasks::run_once(tt.clone(), async move {
        let input_op = create_input(test);
        let input = input_op.resolve().strongly_consistent().await?;
        let output = read_state(input, test);
        assert_eq!(*output.read_strongly_consistent().await?, 0);
        assert_eq!(
            gate.executions.load(Ordering::SeqCst),
            executions,
            "read_state must be reused, otherwise it registers again and hides a lost invalidator"
        );

        input_op.read_strongly_consistent().await?.state.set(1);
        assert_eq!(*output.read_strongly_consistent().await?, 1);
        anyhow::Ok(())
    })
    .await;
    tt.stop_and_wait().await;
    result.unwrap();
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn state_read_during_snapshot_is_invalidated_in_same_session() {
    state_change_invalidates_reader(SAME_SESSION, "state_invalidator_same_session", false).await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn state_read_during_snapshot_is_invalidated_after_restart() {
    state_change_invalidates_reader(RESTART, "state_invalidator_restart", true).await;
}

#[turbo_tasks::value]
struct EvictableInput {
    state: State<u32>,
}

#[turbo_tasks::function(operation, root)]
fn create_evictable_input() -> Vc<EvictableInput> {
    EvictableInput {
        state: State::new(0),
    }
    .cell()
}

/// A `State` in an evictable cell can lose invalidators, so creating one is an error.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn state_in_evictable_cell_fails() {
    let dir = create_persistence_dir("state_in_evictable_cell_fails");
    let tt = reopen_tt_with_gc(&dir);
    let error = turbo_tasks::run_once(tt.clone(), async move {
        anyhow::Ok(
            create_evictable_input()
                .read_strongly_consistent()
                .await
                .err()
                .map(|error| format!("{error:?}")),
        )
    })
    .await;
    tt.stop_and_wait().await;
    let error = error
        .unwrap()
        .expect("storing a State in an evictable cell must fail");
    assert!(error.contains("evict = \"never\""), "{error}");
}
