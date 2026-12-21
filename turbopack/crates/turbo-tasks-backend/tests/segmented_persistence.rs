#![cfg(not(target_family = "wasm"))]
#![feature(arbitrary_self_types)]
#![feature(arbitrary_self_types_pointers)]
#![allow(clippy::needless_return)] // tokio macro-generated code doesn't respect this

mod gc_fixture;
mod util;

use std::{path::Path, sync::Arc, time::Duration};

use turbo_tasks::TurboTasks;
use turbo_tasks_backend::{
    BackendOptions, BackingStorageOptions, EvictionMode, GitVersionInfo, StorageMode,
    TurboTasksBackend, compact_database, segmented_backing_storage,
};

use crate::{
    gc_fixture::{create_generation, expected_value, wide_root},
    util::create_persistence_dir,
};

const VERSION_INFO: GitVersionInfo<'static> = GitVersionInfo {
    describe: "test-segmented",
    dirty: false,
};

fn open_segmented_tt(path: &Path) -> Arc<TurboTasks<TurboTasksBackend>> {
    let (backing_storage, _state) = segmented_backing_storage(
        path,
        &VERSION_INFO,
        BackingStorageOptions {
            is_ci: false,
            is_short_session: true,
            skip_compaction: true,
        },
    )
    .expect("segmented_backing_storage should open cleanly");

    TurboTasks::new(TurboTasksBackend::new(
        BackendOptions {
            num_workers: Some(2),
            small_preallocation: true,
            storage_mode: Some(StorageMode::ReadWriteOnShutdown),
            eviction_mode: EvictionMode::Full,
            gc: Some(true),
            gc_root_ttl: Some(Duration::ZERO),
            gc_min_progress: Some(Duration::from_secs(60 * 60)),
            ..Default::default()
        },
        backing_storage,
    ))
}

/// End-to-end persistence lifecycle exercising `TurboTasksBackend` on top of
/// `segmented_backing_storage` and offline `compact_database`:
///
/// 1. Cold build writes base segments + sharded `TaskCache` hash tables.
/// 2. Restart reads back persisted results, mutates the generation input, runs GC to tombstone the
///    disconnected subgraph, and persists the incremental delta log on shutdown.
/// 3. Offline `compact_database` auto-detects `manifest` (without any env var) and compacts the
///    delta log into new segment/HT generations.
/// 4. Final restart verifies the post-compaction graph returns exact expected values.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn segmented_backend_restart_gc_and_offline_compact() {
    const WIDTH: u32 = 32;
    let dir = create_persistence_dir("segmented_backend_lifecycle");

    // Session 1: Cold build -> persist base segments + hash tables on stop.
    {
        let tt = open_segmented_tt(dir.path());
        let val = turbo_tasks::run_once(tt.clone(), async move {
            let gen_vc = create_generation().resolve().strongly_consistent().await?;
            let out = wide_root(gen_vc, WIDTH).read_strongly_consistent().await?;
            anyhow::Ok(*out)
        })
        .await
        .unwrap();
        assert_eq!(val, expected_value(0, WIDTH));
        tt.stop_and_wait().await;
    }

    // Session 2: Warm restart -> mutate generation -> GC old subgraph -> delta append on stop.
    {
        let tt = open_segmented_tt(dir.path());
        let val_warm = turbo_tasks::run_once(tt.clone(), async move {
            let gen_vc = create_generation().resolve().strongly_consistent().await?;
            let out = wide_root(gen_vc, WIDTH).read_strongly_consistent().await?;
            anyhow::Ok(*out)
        })
        .await
        .unwrap();
        assert_eq!(val_warm, expected_value(0, WIDTH));

        let val_updated = turbo_tasks::run_once(tt.clone(), async move {
            let gen_op = create_generation();
            let gen_vc = gen_op.resolve().strongly_consistent().await?;
            gen_op.read_strongly_consistent().await?.set(1);
            let out = wide_root(gen_vc, WIDTH).read_strongly_consistent().await?;
            anyhow::Ok(*out)
        })
        .await
        .unwrap();
        assert_eq!(val_updated, expected_value(1, WIDTH));

        let collected = tt.backend().gc_for_testing(&tt);
        assert!(
            collected > 0,
            "GC should collect disconnected generation-0 subgraph"
        );
        tt.stop_and_wait().await;
    }

    // Offline compaction via public `compact_database` (auto-detects segmented `manifest`).
    compact_database(dir.path(), &VERSION_INFO, true)
        .expect("compact_database should compact segmented cache cleanly");

    // Session 3: Restart after offline compaction and verify persisted state.
    {
        let tt = open_segmented_tt(dir.path());
        let val_final = turbo_tasks::run_once(tt.clone(), async move {
            let gen_vc = create_generation().resolve().strongly_consistent().await?;
            let out = wide_root(gen_vc, WIDTH).read_strongly_consistent().await?;
            anyhow::Ok(*out)
        })
        .await
        .unwrap();
        assert_eq!(val_final, expected_value(1, WIDTH));
        tt.stop_and_wait().await;
    }
}
