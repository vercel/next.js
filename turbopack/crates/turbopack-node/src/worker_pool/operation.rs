use std::{
    process::ExitStatus,
    sync::{Arc, LazyLock},
    time::Duration,
};

use anyhow::{Context, Result};
use bytes::Bytes;
use turbo_rcstr::RcStr;

use crate::{
    evaluate::{Operation, WorkerExitedError},
    ids::{TaskId, WorkerId},
    task_channels::{TaskChannel, TaskChannelMap},
    worker_channels::{WorkerChannel, WorkerChannels, recv_task_message},
    worker_permits::OperationPermits,
    worker_pool::worker_thread,
    worker_pool_state::{PoolState, PoolWorker},
};

#[turbo_tasks::value(cell = "new", serialization = "skip", eq = "manual", shared)]
#[derive(Clone, PartialEq, Eq, Hash)]
pub(super) struct WorkerOptions {
    pub(super) filename: RcStr,
    pub(super) cwd: RcStr,
}

// Allow dead_code for test builds where napi exports are not entry points
#[allow(dead_code)]
pub(super) struct TaskMessage {
    pub(super) task_id: TaskId,
    pub(super) data: Bytes,
}

#[derive(Default)]
pub(super) struct WorkerPoolOperation {
    /// Rust -> Worker channels, by worker id.
    pub(super) worker_channels: Arc<WorkerChannels>,
    /// Worker -> Rust channels, by task id.
    task_channels: Arc<TaskChannelMap>,
}

impl WorkerPoolOperation {
    /// Delivers a message from a worker to its task. A message for a task that already finished,
    /// e.g. because its operation was cancelled, is dropped.
    pub(super) fn send_task_message(&self, message: TaskMessage) {
        // Synchronous and non-blocking, so it can be called on the napi env thread.
        self.task_channels.send(message.task_id, message.data);
    }
}

pub(super) static WORKER_POOL_OPERATION: LazyLock<WorkerPoolOperation> =
    LazyLock::new(WorkerPoolOperation::default);

/// Terminates the worker `worker_id`: closes its channel and stops its thread.
pub(super) fn terminate_worker(
    worker_options: Arc<WorkerOptions>,
    worker_id: WorkerId,
) -> Result<()> {
    WORKER_POOL_OPERATION.worker_channels.terminate(
        worker_options,
        worker_id,
        worker_thread::terminate_worker_thread,
    );
    Ok(())
}

/// [`TerminateWorker`](crate::worker_pool_state::TerminateWorker) for pool states.
pub(super) fn terminate_pool_worker(worker_options: &Arc<WorkerOptions>, worker_id: WorkerId) {
    // Terminating a worker never fails.
    let _ = terminate_worker(worker_options.clone(), worker_id);
}

/// [`IsAlive`](crate::worker_pool_state::IsAlive) for pool states: a worker is alive until it exits
/// on its own or is terminated, which closes its channel.
pub(super) fn is_worker_alive(worker_id: WorkerId) -> bool {
    WORKER_POOL_OPERATION.worker_channels.is_open(worker_id)
}

/// Pre-allocated channels for a single task's communication.
/// Holds Arc references to avoid HashMap lookups during send/recv.
pub(super) struct TaskChannels {
    /// Channel for Rust -> Worker communication (task_id, data)
    worker_channel: Arc<WorkerChannel>,
    /// Channel for Worker -> Rust communication (data), closed when this is dropped
    task_channel: TaskChannel,
    task_id: TaskId,
}

impl TaskChannels {
    /// Create and register channels for a new task on the running worker `worker_id`.
    /// The task channel is open until this is dropped, so the JS worker can respond.
    pub(super) fn new(task_id: TaskId, worker_id: WorkerId) -> Result<Self> {
        let Some(worker_channel) = WORKER_POOL_OPERATION.worker_channels.get(worker_id) else {
            // The worker exited after it was handed to this operation.
            return Err(WorkerExitedError.into());
        };

        let task_channel = WORKER_POOL_OPERATION.task_channels.open(task_id);

        Ok(Self {
            worker_channel,
            task_channel,
            task_id,
        })
    }

    /// Send message to worker (Rust -> JS Worker)
    async fn send_to_worker(&self, message: Bytes) -> Result<()> {
        self.worker_channel
            .send((self.task_id, message))
            .context("failed to send message to worker")
    }

    /// Receive message from worker (JS Worker -> Rust). Fails if the worker exits first.
    async fn recv_from_worker(&self) -> Result<Bytes> {
        recv_task_message(&self.task_channel, &self.worker_channel)
            .await
            .context("failed to recv task message")
    }
}

pub(super) struct WorkerOperation {
    pub(super) worker_options: Arc<WorkerOptions>,
    pub(super) worker_id: WorkerId,
    /// The time the worker spent in operations before this one.
    pub(super) invested: Duration,
    pub(super) state: Arc<PoolState>,
    pub(super) on_drop: Option<Box<dyn FnOnce(PoolWorker) + Send + Sync>>,
    /// Released after the worker is returned to the pool.
    pub(super) permits: OperationPermits,
    /// Pre-allocated channels for this task
    pub(super) channels: TaskChannels,
}

impl Drop for WorkerOperation {
    fn drop(&mut self) {
        // Records the operation in the pool's stats, even if the worker isn't reused.
        let elapsed = self.permits.finish();
        if let Some(on_drop) = self.on_drop.take() {
            on_drop(PoolWorker {
                invested: self.invested + elapsed,
                id: self.worker_id,
            });
        }
        // TaskChannels handles its own cleanup in its Drop impl
    }
}

#[async_trait::async_trait]
impl Operation for WorkerOperation {
    async fn recv(&mut self) -> Result<Bytes> {
        self.channels.recv_from_worker().await
    }

    async fn send(&mut self, message: Bytes) -> Result<()> {
        self.channels.send_to_worker(message).await
    }

    async fn wait_or_kill(&mut self) -> Result<ExitStatus> {
        if self.on_drop.is_some() {
            self.state.stats.lock().remove_worker();
            self.on_drop = None;
        }
        terminate_worker(self.worker_options.clone(), self.worker_id)?;
        Ok(ExitStatus::default())
    }

    fn disallow_reuse(&mut self) {
        if self.on_drop.is_some() {
            self.state.stats.lock().remove_worker();
            self.on_drop = None;
            // Clearing the return-to-pool callback does not stop the underlying Node.js worker.
            let _ = terminate_worker(self.worker_options.clone(), self.worker_id);
        }
    }

    fn release_concurrency_permit(&mut self) {
        self.permits.release_concurrency_permit();
    }

    async fn acquire_concurrency_permit(&mut self) -> Result<()> {
        self.permits.acquire_concurrency_permit().await;
        Ok(())
    }
}
