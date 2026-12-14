#![allow(clippy::needless_return)] // tokio macro-generated code doesn't respect this

//! Regression test: canceling a task that is gone must not panic.
//!
//! During shutdown, a task can be scheduled after the foreground jobs have been drained and only be
//! picked up by the executor once `stopped` is set. Its cancellation then looks the task up while
//! storage may already be torn down. A task that is in neither memory nor persistent storage has no
//! state to notify or update, and treating it as a hard error aborted the process.

mod util;

use turbo_tasks::{TaskId, backend::Backend};

use crate::util::create_tt;

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn cancel_of_missing_task_does_not_panic() {
    let (tt, _persistence_dir) = create_tt("cancel_of_missing_task_does_not_panic");

    // A persistent task id that was never created in this fresh database.
    let missing = TaskId::try_from(1_000_000u32).unwrap();
    assert!(!missing.is_transient());

    let tt_inner = tt.clone();
    turbo_tasks::run_once(tt.clone(), async move {
        tt_inner
            .backend()
            .task_execution_canceled(missing, &tt_inner);
        anyhow::Ok(())
    })
    .await
    .unwrap();

    tt.stop_and_wait().await;
}
