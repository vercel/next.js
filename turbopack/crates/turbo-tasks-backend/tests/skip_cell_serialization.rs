#![feature(arbitrary_self_types)]
#![feature(arbitrary_self_types_pointers)]
#![allow(clippy::needless_return)] // tokio macro-generated code doesn't respect this

//! Cells of `skip_cell_serialization` functions are rebuilt from task inputs after restore.

mod util;

use std::sync::atomic::{AtomicU32, Ordering};

use anyhow::Result;
use turbo_tasks::{ReadRef, Vc};

use crate::util::{create_persistence_dir, reopen_tt_with_gc};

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
