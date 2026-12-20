#![feature(arbitrary_self_types)]
#![feature(arbitrary_self_types_pointers)]
#![allow(clippy::needless_return)] // tokio macro-generated code doesn't respect this

//! Deferred reverse dependency edges (`BackendOptions::deferred_dependency_edges`): a tracked read
//! buffers the reverse edge on the read task. These tests check that buffered edges invalidate
//! their readers, are persisted by a snapshot, and are removed when they become outdated.
//!
//! Inside `run_once` the backend never becomes idle, so edges stay buffered until a snapshot.
//! Edges are normally only deferred for reads of contended tasks, so these tests defer them for
//! all reads. They still pass with deferred edges disabled (`TURBO_ENGINE_DEFERRED_EDGES=0`).

mod util;

use std::sync::atomic::{AtomicU32, Ordering};

use anyhow::Result;
use turbo_tasks::{ResolvedVc, State, Vc};

use crate::util::create_tt;

/// A persistent backend that defers edges for all reads, see the module docs.
fn create_tt_deferring_all_reads(
    name: &str,
) -> (
    std::sync::Arc<turbo_tasks::TurboTasks<turbo_tasks_backend::TurboTasksBackend>>,
    tempfile::TempDir,
) {
    let (tt, dir) = create_tt(name);
    tt.backend().defer_all_reads_for_testing();
    (tt, dir)
}

#[turbo_tasks::value(transparent)]
struct Step(State<u32>);

#[turbo_tasks::function(operation, root)]
fn create_state(initial: u32) -> Vc<Step> {
    Step(State::new(initial)).cell()
}

/// Reads the state. Its cell changes when the state changes.
#[turbo_tasks::function]
async fn value_of(input: ResolvedVc<Step>) -> Result<Vc<u32>> {
    Ok(Vc::cell(*input.await?.get()))
}

/// Reads the output and the cell of `value_of(input)`, so the read task (`value_of`) gets an
/// output dependent and a cell dependent.
#[turbo_tasks::function(operation, root)]
async fn plus_one(input: ResolvedVc<Step>) -> Result<Vc<u32>> {
    Ok(Vc::cell(*value_of(*input).await? + 1))
}

/// Number of executions of [`maybe_read`].
static MAYBE_READ_EXECUTIONS: AtomicU32 = AtomicU32::new(0);

/// Reads `value_of(value)` only while `value_of(flag)` is non-zero.
#[turbo_tasks::function(operation, root)]
async fn maybe_read(flag: ResolvedVc<Step>, value: ResolvedVc<Step>) -> Result<Vc<u32>> {
    MAYBE_READ_EXECUTIONS.fetch_add(1, Ordering::SeqCst);
    Ok(Vc::cell(if *value_of(*flag).await? != 0 {
        *value_of(*value).await?
    } else {
        0
    }))
}

/// Asserts that edges are buffered, if deferred edges are enabled (they can be disabled with
/// `TURBO_ENGINE_DEFERRED_EDGES=0`).
fn assert_buffered(tt: &turbo_tasks::TurboTasks<turbo_tasks_backend::TurboTasksBackend>) {
    if let Some(count) = tt.backend().deferred_edge_count_for_testing() {
        assert!(count > 0, "expected buffered dependency edges");
    }
}

/// A change of a read task's cell and output invalidates readers whose reverse edges are still
/// buffered.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn buffered_edges_invalidate_readers() {
    let (tt, _persistence_dir) = create_tt_deferring_all_reads("deferred_edges_invalidate");
    let tt2 = tt.clone();
    let result = turbo_tasks::run_once(tt.clone(), async move {
        let state_op = create_state(1);
        let state_vc = state_op.resolve().strongly_consistent().await?;
        let state = state_op.read_strongly_consistent().await?;

        let output = plus_one(state_vc);
        assert_eq!(*output.read_strongly_consistent().await?, 2);
        assert_buffered(&tt2);

        state.set(5);
        assert_eq!(*output.read_strongly_consistent().await?, 6);
        state.set(7);
        assert_eq!(*output.read_strongly_consistent().await?, 8);
        anyhow::Ok(())
    })
    .await;
    tt.stop_and_wait().await;
    result.unwrap();
}

/// A snapshot applies buffered edges before it persists, so a reader is still invalidated after its
/// read task was evicted and restored from disk.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn snapshot_persists_buffered_edges() {
    let (tt, _persistence_dir) = create_tt_deferring_all_reads("deferred_edges_snapshot");
    let tt2 = tt.clone();
    let result = turbo_tasks::run_once(tt.clone(), async move {
        let state_op = create_state(1);
        let state_vc = state_op.resolve().strongly_consistent().await?;
        let state = state_op.read_strongly_consistent().await?;

        let output = plus_one(state_vc);
        assert_eq!(*output.read_strongly_consistent().await?, 2);
        assert_buffered(&tt2);

        let outcome = tt2.backend().snapshot_and_evict_for_testing(&tt2);
        assert!(outcome.had_new_data);
        let evicted = outcome.eviction_counts;
        assert!(
            evicted.full + evicted.data_and_meta + evicted.data_only + evicted.meta_only > 0,
            "expected some tasks to be evicted"
        );
        if let Some(count) = tt2.backend().deferred_edge_count_for_testing() {
            assert_eq!(count, 0, "a snapshot applies all buffered edges");
        }

        // The edges must have been persisted with the read task, which is restored from disk.
        state.set(10);
        assert_eq!(*output.read_strongly_consistent().await?, 11);
        anyhow::Ok(())
    })
    .await;
    tt.stop_and_wait().await;
    result.unwrap();
}

/// An outdated edge that is still buffered is removed, so the former reader isn't invalidated by
/// the read task anymore, and reading it again adds the edge once.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn outdated_buffered_edge_is_removed() {
    let (tt, _persistence_dir) = create_tt_deferring_all_reads("deferred_edges_outdated");
    let tt2 = tt.clone();
    let result = turbo_tasks::run_once(tt.clone(), async move {
        let flag_op = create_state(1);
        let flag_vc = flag_op.resolve().strongly_consistent().await?;
        let flag = flag_op.read_strongly_consistent().await?;
        let value_op = create_state(3);
        let value_vc = value_op.resolve().strongly_consistent().await?;
        let value = value_op.read_strongly_consistent().await?;

        let output = maybe_read(flag_vc, value_vc);
        assert_eq!(*output.read_strongly_consistent().await?, 3);
        assert_buffered(&tt2);
        let executions = MAYBE_READ_EXECUTIONS.load(Ordering::SeqCst);

        // The second execution doesn't read `value_of(value)` anymore.
        flag.set(0);
        assert_eq!(*output.read_strongly_consistent().await?, 0);
        assert_eq!(MAYBE_READ_EXECUTIONS.load(Ordering::SeqCst), executions + 1);

        // So a change of it doesn't invalidate `maybe_read`. `plus_one` recomputes
        // `value_of(value)`, which changes its cell.
        value.set(4);
        assert_eq!(*plus_one(value_vc).read_strongly_consistent().await?, 5);
        assert_eq!(*output.read_strongly_consistent().await?, 0);
        assert_eq!(MAYBE_READ_EXECUTIONS.load(Ordering::SeqCst), executions + 1);

        // Reading it again adds the edges again (a stale duplicate would trip a debug assertion
        // in `EdgeSet::push`), and they invalidate `maybe_read` once more.
        flag.set(1);
        assert_eq!(*output.read_strongly_consistent().await?, 4);
        value.set(6);
        assert_eq!(*output.read_strongly_consistent().await?, 6);
        anyhow::Ok(())
    })
    .await;
    tt.stop_and_wait().await;
    result.unwrap();
}
