#![feature(arbitrary_self_types)]
#![feature(arbitrary_self_types_pointers)]
#![allow(clippy::needless_return)] // tokio macro-generated code doesn't respect this

//! Cells of `skip_cell_serialization` functions are rebuilt from task inputs after restore.

mod util;

use std::sync::atomic::{AtomicU32, Ordering};

use anyhow::Result;
use turbo_tasks::{ReadRef, ResolvedVc, State, Vc};
use turbo_tasks_testing::{Registration, register, run};

use crate::util::{create_persistence_dir, reopen_tt_with_gc};

static REGISTRATION: Registration = register!();

static INTERNED_EXECUTIONS: AtomicU32 = AtomicU32::new(0);
static PERSISTED_EXECUTIONS: AtomicU32 = AtomicU32::new(0);
static INTERNED_READER_EXECUTIONS: AtomicU32 = AtomicU32::new(0);
static PERSISTED_READER_EXECUTIONS: AtomicU32 = AtomicU32::new(0);

#[turbo_tasks::value(shared, task_input)]
#[derive(Clone, Debug, Hash)]
struct Payload {
    value: u32,
    text: String,
}

#[turbo_tasks::function(skip_cell_serialization)]
fn interned(payload: ReadRef<Payload>) -> Vc<Payload> {
    INTERNED_EXECUTIONS.fetch_add(1, Ordering::SeqCst);
    ReadRef::cell(payload)
}

#[turbo_tasks::function]
fn persisted(payload: ReadRef<Payload>) -> Vc<Payload> {
    PERSISTED_EXECUTIONS.fetch_add(1, Ordering::SeqCst);
    ReadRef::cell(payload)
}

#[turbo_tasks::function]
async fn read_interned(payload: Vc<Payload>) -> Result<Vc<u32>> {
    INTERNED_READER_EXECUTIONS.fetch_add(1, Ordering::SeqCst);
    Ok(Vc::cell(payload.await?.value))
}

#[turbo_tasks::function]
async fn read_persisted(payload: Vc<Payload>) -> Result<Vc<u32>> {
    PERSISTED_READER_EXECUTIONS.fetch_add(1, Ordering::SeqCst);
    Ok(Vc::cell(payload.await?.value))
}

fn payload(value: u32) -> ReadRef<Payload> {
    ReadRef::new_owned(Payload {
        value,
        text: format!("payload-{value}"),
    })
}

#[turbo_tasks::function(operation, root)]
fn interned_op() -> Vc<Payload> {
    interned(payload(1))
}

#[turbo_tasks::function(operation, root)]
fn persisted_op() -> Vc<Payload> {
    persisted(payload(2))
}

#[turbo_tasks::function(operation, root)]
fn read_interned_op() -> Vc<u32> {
    read_interned(interned(payload(1)))
}

#[turbo_tasks::function(operation, root)]
fn read_persisted_op() -> Vc<u32> {
    read_persisted(persisted(payload(2)))
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn skipped_cells_are_recomputed_and_share_task_input() {
    let dir = create_persistence_dir("skip_cell_serialization");

    {
        let tt = reopen_tt_with_gc(&dir);
        turbo_tasks::run_once(tt.clone(), async move {
            assert_eq!(*read_interned_op().read_strongly_consistent().await?, 1);
            assert_eq!(*read_persisted_op().read_strongly_consistent().await?, 2);
            anyhow::Ok(())
        })
        .await
        .unwrap();
        tt.backend().snapshot_and_evict_for_testing(&tt);
        tt.stop_and_wait().await;
    }

    assert_eq!(INTERNED_EXECUTIONS.load(Ordering::SeqCst), 1);
    assert_eq!(PERSISTED_EXECUTIONS.load(Ordering::SeqCst), 1);
    assert_eq!(INTERNED_READER_EXECUTIONS.load(Ordering::SeqCst), 1);
    assert_eq!(PERSISTED_READER_EXECUTIONS.load(Ordering::SeqCst), 1);

    let tt = reopen_tt_with_gc(&dir);
    turbo_tasks::run_once(tt.clone(), async move {
        let interned = interned_op().read_strongly_consistent().await?;
        let persisted = persisted_op().read_strongly_consistent().await?;
        assert_eq!(interned.value, 1);
        assert_eq!(interned.text, "payload-1");
        assert_eq!(persisted.value, 2);
        assert_eq!(persisted.text, "payload-2");

        // References: the restored task input, the recomputed cell and `interned` itself.
        assert_eq!(
            triomphe::Arc::strong_count(&ReadRef::into_raw_arc(interned.clone())),
            4,
            "the recomputed cell must share the restored task input allocation"
        );
        // References: the separately decoded cell and `persisted` itself.
        assert_eq!(
            triomphe::Arc::strong_count(&ReadRef::into_raw_arc(persisted.clone())),
            3,
            "a persisted cell is decoded separately from the task input"
        );

        assert_eq!(*read_interned_op().read_strongly_consistent().await?, 1);
        assert_eq!(*read_persisted_op().read_strongly_consistent().await?, 2);
        anyhow::Ok(())
    })
    .await
    .unwrap();
    tt.stop_and_wait().await;

    assert_eq!(INTERNED_EXECUTIONS.load(Ordering::SeqCst), 2);
    assert_eq!(PERSISTED_EXECUTIONS.load(Ordering::SeqCst), 1);
    assert_eq!(INTERNED_READER_EXECUTIONS.load(Ordering::SeqCst), 1);
    assert_eq!(PERSISTED_READER_EXECUTIONS.load(Ordering::SeqCst), 1);
}

/// A `skip_cell_serialization` task still changes its cells when it re-executes, e.g. after a
/// state change. Readers must be invalidated and see the new values, including when the number of
/// cells grows and shrinks, and through the snapshot/evict and restart cycles the harness runs.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn skipped_cells_still_invalidate_readers_on_change() {
    run(&REGISTRATION, async || {
        let input_op = changing_input_operation();
        let input_vc = input_op.resolve().strongly_consistent().await?;
        let input = input_op.read_strongly_consistent().await?;
        input.state.set(0);

        let output = sum_of_cells_operation(input_vc);
        assert_eq!(*output.read_strongly_consistent().await?, summary(1, 0));

        for (value, count, sum) in [(3, 4, 6), (1, 2, 1), (5, 6, 15), (0, 1, 0), (2, 3, 3)] {
            input.state.set(value);
            assert_eq!(
                *output.read_strongly_consistent().await?,
                summary(count, sum)
            );
        }

        anyhow::Ok(())
    })
    .await
    .unwrap();
}

#[turbo_tasks::value(evict = "never")]
struct ChangingInput {
    state: State<u32>,
}

#[turbo_tasks::function(operation, root)]
fn changing_input_operation() -> Vc<ChangingInput> {
    ChangingInput {
        state: State::new(0),
    }
    .cell()
}

#[turbo_tasks::value(transparent)]
struct Cells(Vec<ResolvedVc<u32>>);

/// Creates one cell per value in `0..=state`, so the task's cells change in value and in count.
#[turbo_tasks::function(skip_cell_serialization)]
async fn state_dependent_cells(input: Vc<ChangingInput>) -> Result<Vc<Cells>> {
    let n = input.await?.state.get();
    let cells = (0..=n)
        .map(ResolvedVc::cell)
        .collect::<Vec<ResolvedVc<u32>>>();
    Ok(Vc::cell(cells))
}

#[turbo_tasks::value]
#[derive(Debug)]
struct Summary {
    count: u32,
    sum: u32,
}

fn summary(count: u32, sum: u32) -> Summary {
    Summary { count, sum }
}

/// Returns the number of cells and the sum of their values.
#[turbo_tasks::function]
async fn sum_of_cells(input: Vc<ChangingInput>) -> Result<Vc<Summary>> {
    let cells = state_dependent_cells(input).await?;
    let mut sum = 0;
    for cell in cells.iter() {
        sum += *cell.await?;
    }
    Ok(summary(cells.len() as u32, sum).cell())
}

#[turbo_tasks::function(operation, root)]
async fn sum_of_cells_operation(input: ResolvedVc<ChangingInput>) -> Result<Vc<Summary>> {
    let value = sum_of_cells(*input).await?;
    Ok(summary(value.count, value.sum).cell())
}
