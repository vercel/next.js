#![feature(arbitrary_self_types)]

use std::sync::atomic::{AtomicU32, Ordering};

use anyhow::Result;
use next_api::project::activate_lazy_chunk_operation;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{TurboTasks, Vc};
use turbo_tasks_backend::{
    BackendOptions, BackingStorageOptions, GitVersionInfo, StorageMode, TurboTasksBackend,
    turbo_backing_storage,
};
use turbopack_ecmascript::async_chunk::proxy::{activation_key, lazy_compilation_state};

#[turbo_tasks::function(operation, root)]
async fn is_active_operation(key: RcStr) -> Result<Vc<bool>> {
    READER_EXECUTIONS.fetch_add(1, Ordering::SeqCst);
    Ok(Vc::cell(lazy_compilation_state(key).await?.is_active()))
}

async fn activate(key: &RcStr) -> Result<()> {
    let chunk_path: RcStr = format!("static/chunks/{key}.js").into();
    assert!(
        *activate_lazy_chunk_operation(chunk_path)
            .read_strongly_consistent()
            .await?
    );
    Ok(())
}

/// The number of executions of [`is_active_operation`]. A reader that executes again after a
/// restart returns the same value as a reused one, so only this shows whether it was reused.
static READER_EXECUTIONS: AtomicU32 = AtomicU32::new(0);

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn lazy_compilation_activation_survives_restarts() {
    let cache = tempfile::tempdir().unwrap();
    let activated = activation_key("test-lazy-module-activated");
    let deferred = activation_key("test-lazy-module-deferred");

    // Session 0 persists an active and an inactive reader. Session 1 reuses both, and then
    // activates the second import. Session 2 reuses both again.
    for session in 0..3 {
        let tt = TurboTasks::new(TurboTasksBackend::new(
            BackendOptions {
                num_workers: Some(2),
                small_preallocation: true,
                storage_mode: Some(StorageMode::ReadWriteOnShutdown),
                ..Default::default()
            },
            turbo_backing_storage(
                cache.path(),
                &GitVersionInfo {
                    describe: "lazy-compilation-test",
                    dirty: false,
                },
                BackingStorageOptions {
                    is_short_session: true,
                    ..Default::default()
                },
            )
            .unwrap()
            .0,
        ));

        let (activated, deferred) = (activated.clone(), deferred.clone());
        tt.run_once(async move {
            if session == 0 {
                activate(&activated).await?;
            }
            let executions = READER_EXECUTIONS.load(Ordering::SeqCst);
            assert!(
                *is_active_operation(activated)
                    .read_strongly_consistent()
                    .await?,
                "an activated import must stay active in session {session}"
            );
            assert_eq!(
                *is_active_operation(deferred.clone())
                    .read_strongly_consistent()
                    .await?,
                session == 2,
                "only activation may activate an import (session {session})"
            );
            if session > 0 {
                assert_eq!(
                    READER_EXECUTIONS.load(Ordering::SeqCst),
                    executions,
                    "restored readers must be reused in session {session}"
                );
            }
            if session == 1 {
                activate(&deferred).await?;
                assert!(
                    *is_active_operation(deferred)
                        .read_strongly_consistent()
                        .await?,
                    "activation must invalidate a restored reader"
                );
                assert_eq!(
                    READER_EXECUTIONS.load(Ordering::SeqCst),
                    executions + 1,
                    "activation must only execute the reader of the activated import"
                );
            }
            assert!(
                !*activate_lazy_chunk_operation(rcstr!("static/chunks/ordinary.js"))
                    .read_strongly_consistent()
                    .await?
            );
            anyhow::Ok(())
        })
        .await
        .unwrap();
        tt.stop_and_wait().await;
    }
}
