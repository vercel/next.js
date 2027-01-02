use std::{
    path::PathBuf,
    sync::{
        Arc,
        atomic::{AtomicU32, Ordering},
    },
};

use anyhow::Result;
use rustc_hash::FxHashMap;
use turbo_rcstr::{RcStr, rcstr};
use turbo_tasks::{ResolvedVc, duration_span};
use turbo_tasks_fs::FileSystemPath;

#[cfg(all(test, feature = "process_pool", not(target_family = "wasm")))]
use crate::pool_stats::PoolStatsSnapshot;
use crate::{
    AssetsForSourceMapping,
    backend::{CreatePoolFuture, CreatePoolOptions, NodeBackend, NodePoolOptions},
    evaluate::{EvaluateOperation, EvaluatePool, Operation},
    ids::TaskId,
    worker_permits::{IdleWorker, OperationPermits, WorkerPermits},
    worker_pool::{
        operation::{
            TaskChannels, WorkerOperation, WorkerOptions, is_worker_alive, terminate_pool_worker,
            terminate_worker,
        },
        worker_thread::create_worker,
    },
    worker_pool_state::{PoolStateOwner, PoolWorker},
};

mod operation;
mod worker_thread;

static OPERATION_TASK_ID: AtomicU32 = AtomicU32::new(1);

#[turbo_tasks::value(
    cell = "new",
    serialization = "skip",
    evict = "last",
    eq = "manual",
    shared
)]
struct WorkerThreadPool {
    worker_options: Arc<WorkerOptions>,
    concurrency: usize,
    assets_for_source_mapping: ResolvedVc<AssetsForSourceMapping>,
    assets_root: FileSystemPath,
    project_dir: FileSystemPath,
    /// This pool's state, closed when the pool is dropped. Derefs to the state. Each pool has its
    /// own state, even if another pool has the same `worker_options`.
    #[turbo_tasks(unsafe_ignore, debug_ignore)]
    state: PoolStateOwner<Arc<WorkerOptions>>,
    #[turbo_tasks(unsafe_ignore, debug_ignore)]
    permits: WorkerPermits,
}

impl WorkerThreadPool {
    fn create(
        cwd: PathBuf,
        entrypoint: PathBuf,
        // The worker thread will inherit env from parent process, so it's not needed
        _env: FxHashMap<RcStr, RcStr>,
        assets_for_source_mapping: ResolvedVc<AssetsForSourceMapping>,
        assets_root: FileSystemPath,
        project_dir: FileSystemPath,
        concurrency: usize,
        debug: bool,
        pool_options: NodePoolOptions,
    ) -> EvaluatePool {
        let cwd: RcStr = cwd.to_string_lossy().into();
        let filename: RcStr = entrypoint.to_string_lossy().into();
        let worker_options = Arc::new(WorkerOptions { cwd, filename });
        let state = PoolStateOwner::new(
            worker_options.clone(),
            terminate_pool_worker,
            is_worker_alive,
            pool_options,
        );
        let concurrency = if debug { 1 } else { concurrency };
        let permits = WorkerPermits::new(state.stats.clone(), concurrency);
        EvaluatePool::new(
            Box::new(Self {
                worker_options,
                concurrency,
                assets_for_source_mapping,
                assets_root: assets_root.clone(),
                project_dir: project_dir.clone(),
                state,
                permits,
            }) as Box<dyn EvaluateOperation>,
            assets_for_source_mapping,
            assets_root,
            project_dir,
        )
    }

    async fn acquire_worker(&self) -> Result<(PoolWorker, OperationPermits)> {
        self.permits
            .acquire(
                || {
                    if let Some(worker) = self.state.pop_idle() {
                        return IdleWorker::Ready(worker);
                    }
                    match self.state.pop_idle_or_waiter() {
                        Ok(worker) => IdleWorker::Ready(worker),
                        Err(waiter) => IdleWorker::Wait(async { Ok(waiter.recv().await?) }),
                    }
                },
                || async {
                    let worker_id = create_worker(self.worker_options.clone()).await?;
                    Ok(PoolWorker::fresh(worker_id))
                },
            )
            .await
    }
}

/// Runs Node.js code in pools of worker threads.
#[turbo_tasks::value(shared)]
pub(crate) struct WorkerThreadsBackend {
    pub(crate) pool_options: NodePoolOptions,
}

#[turbo_tasks::value_impl]
impl NodeBackend for WorkerThreadsBackend {
    fn runtime_module_path(&self) -> RcStr {
        rcstr!("worker_thread/evaluate.ts")
    }

    fn globals_module_path(&self) -> RcStr {
        rcstr!("worker_thread/globals.ts")
    }

    fn create_pool(&self, options: CreatePoolOptions) -> CreatePoolFuture {
        let pool_options = self.pool_options;
        Box::pin(async move {
            let CreatePoolOptions {
                cwd,
                entrypoint,
                env,
                assets_for_source_mapping,
                assets_root,
                project_dir,
                concurrency,
                debug,
            } = options;

            Ok(WorkerThreadPool::create(
                cwd,
                entrypoint,
                env,
                assets_for_source_mapping,
                assets_root,
                project_dir,
                concurrency,
                debug,
                pool_options,
            ))
        })
    }
}

#[async_trait::async_trait]
impl EvaluateOperation for WorkerThreadPool {
    async fn operation(&self) -> Result<Box<dyn Operation>> {
        let operation = {
            let _guard = duration_span!("Node.js operation", blocking = true);
            let worker_options = self.worker_options.clone();

            let task_id = TaskId(OPERATION_TASK_ID.fetch_add(1, Ordering::Release));

            if task_id.0 == 0 {
                panic!("Node.js operation task id overflow")
            }

            let (worker, permits) = self.acquire_worker().await?;
            let worker_id = worker.id;

            let state = Arc::clone(&self.state);
            let worker_options_for_drop = worker_options.clone();

            // Pre-allocate channels for this task to avoid HashMap lookups during communication
            let channels = match TaskChannels::new(task_id, worker_id) {
                Ok(channels) => channels,
                Err(err) => {
                    // The worker is gone, so it's neither reused nor terminated.
                    self.state.stats.lock().remove_worker();
                    return Err(err);
                }
            };

            WorkerOperation {
                worker_options,
                worker_id,
                state: state.clone(),
                invested: worker.invested,
                on_drop: Some(Box::new(move |worker| {
                    // If the pool was dropped in the meantime, the worker is terminated instead of
                    // being kept idle.
                    if let Some(worker_id) = state.return_worker(worker) {
                        let _ = terminate_worker(worker_options_for_drop, worker_id);
                    }
                })),
                permits,
                channels,
            }
        };

        Ok(Box::new(operation))
    }

    /// Returns a snapshot of the pool's internal statistics.
    #[cfg(all(test, feature = "process_pool", not(target_family = "wasm")))]
    fn stats(&self) -> PoolStatsSnapshot {
        self.state.stats.lock().snapshot()
    }

    fn stopped_description(&self) -> &'static str {
        "Node.js worker thread exited"
    }

    fn pre_warm(&self) {
        // TODO: This is a no-op for worker_pool right now, only process_pool implements it
    }
}
