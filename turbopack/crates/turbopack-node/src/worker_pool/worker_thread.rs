use std::sync::{Arc, LazyLock, OnceLock};

use bytes::Bytes;
use napi::{
    Status,
    bindgen_prelude::Unknown,
    threadsafe_function::{ThreadsafeFunction, ThreadsafeFunctionCallMode},
};
use napi_derive::napi;
use turbo_rcstr::RcStr;

use crate::{
    ids::{TaskId, WorkerId},
    worker_creation::PendingCreations,
    worker_pool::{
        WorkerOptions,
        operation::{TaskMessage, WORKER_POOL_OPERATION},
    },
};

type FatalThreadsafeFunction<T> = ThreadsafeFunction<
    T,
    Unknown<'static>,
    T,
    Status,
    /* CalleeHandled */ false,
    /* Weak */ true,
>;

static WORKER_CREATOR: OnceLock<FatalThreadsafeFunction<NapiWorkerCreation>> = OnceLock::new();

static WORKER_TERMINATOR: OnceLock<FatalThreadsafeFunction<NapiWorkerTermination>> =
    OnceLock::new();

/// The worker creation requests waiting for their worker thread to report itself. A worker whose
/// request was cancelled is terminated like any other, which also closes its channel.
static PENDING_CREATIONS: LazyLock<Arc<PendingCreations<Arc<WorkerOptions>>>> =
    LazyLock::new(|| {
        WORKER_POOL_OPERATION
            .worker_channels
            .pending_creations(terminate_worker_thread)
    });

// Allow dead_code for test builds where napi exports are not entry points
#[allow(dead_code)]
#[napi]
fn register_worker_scheduler(
    #[napi(ts_arg_type = "(arg: NapiWorkerCreation) => any")] creator: FatalThreadsafeFunction<
        NapiWorkerCreation,
    >,
    #[napi(ts_arg_type = "(arg: NapiWorkerTermination) => any")]
    terminator: FatalThreadsafeFunction<NapiWorkerTermination>,
) -> napi::Result<()> {
    WORKER_CREATOR
        .set(creator)
        .map_err(|_| napi::Error::from_reason("Worker creator already registered"))?;
    WORKER_TERMINATOR
        .set(terminator)
        .map_err(|_| napi::Error::from_reason("Worker terminator already registered"))
}

/// Creates a worker thread for the pool `options`, waits until it is ready and returns its id. The
/// id is allocated here, before the worker is launched.
///
/// Cancelling the returned future doesn't leak the worker: it's terminated once it reports itself.
pub(super) async fn create_worker(options: Arc<WorkerOptions>) -> anyhow::Result<WorkerId> {
    let Some(creator) = WORKER_CREATOR.get() else {
        anyhow::bail!("Worker creator not registered");
    };

    let napi_options = (&options).into();
    let waiter = WORKER_POOL_OPERATION
        .worker_channels
        .register_creation(&PENDING_CREATIONS, options)?;
    let worker_id = waiter.id();

    let status = creator.call(
        NapiWorkerCreation {
            worker_id: worker_id.0,
            options: napi_options,
        },
        ThreadsafeFunctionCallMode::NonBlocking,
    );
    if status != Status::Ok {
        WORKER_POOL_OPERATION
            .worker_channels
            .rollback_creation(&PENDING_CREATIONS, worker_id);
        anyhow::bail!("Failed to schedule the creation of a worker thread: {status}");
    }

    let result = waiter.wait().await;
    if result.is_err() {
        WORKER_POOL_OPERATION.worker_channels.close(worker_id);
    }
    result
}

/// Called by a worker thread once it is ready, with the id it was created with.
// Allow dead_code for test builds where napi exports are not entry points
#[allow(dead_code)]
#[napi]
fn worker_created(worker_id: u32) {
    PENDING_CREATIONS.created(WorkerId(worker_id));
}

/// Called when a worker thread failed before it was ready: its constructor threw, or it emitted
/// `error` or `exit`. Returns whether the creation was still pending, i.e. whether the failure was
/// handled here. It is not for a worker that already reported itself as ready.
// Allow dead_code for test builds where napi exports are not entry points
#[allow(dead_code)]
#[napi]
fn worker_creation_failed(worker_id: u32, reason: String) -> bool {
    WORKER_POOL_OPERATION.worker_channels.creation_failed(
        &PENDING_CREATIONS,
        WorkerId(worker_id),
        reason,
    )
}

/// Called when a worker thread that was already ready exits, e.g. because it called
/// `process.exit()`. The worker is not used anymore: operations waiting on it fail, and its pool
/// discards it. Does nothing for a worker that was terminated.
// Allow dead_code for test builds where napi exports are not entry points
#[allow(dead_code)]
#[napi]
fn worker_exited(worker_id: u32) {
    WORKER_POOL_OPERATION
        .worker_channels
        .worker_exited(WorkerId(worker_id));
}

/// Stops the thread of the worker `worker_id`. Use
/// [`terminate_worker`](super::operation::terminate_worker) instead, which also closes its channel.
pub(super) fn terminate_worker_thread(options: Arc<WorkerOptions>, worker_id: WorkerId) {
    if let Some(terminator) = WORKER_TERMINATOR.get() {
        terminator.call(
            NapiWorkerTermination {
                options: options.into(),
                worker_id: worker_id.0,
            },
            ThreadsafeFunctionCallMode::NonBlocking,
        );
    }
}

#[napi(object)]
struct NapiWorkerCreation {
    /// The id of the new worker, allocated before it is launched. The worker reports it back
    /// through `workerCreated` and uses it for its whole lifetime.
    pub worker_id: u32,
    pub options: NapiWorkerOptions,
}

#[napi(object)]
struct NapiWorkerOptions {
    pub filename: RcStr,
    pub cwd: RcStr,
}

impl<T> From<T> for NapiWorkerOptions
where
    T: AsRef<WorkerOptions>,
{
    fn from(pool_options: T) -> Self {
        let WorkerOptions { filename, cwd } = pool_options.as_ref();
        NapiWorkerOptions {
            filename: filename.clone(),
            cwd: cwd.clone(),
        }
    }
}

#[napi(object)]
struct NapiWorkerTermination {
    pub options: NapiWorkerOptions,
    pub worker_id: u32,
}

// Allow dead_code for test builds where napi exports are not entry points
#[allow(dead_code)]
#[napi(object)]
struct NapiTaskMessage {
    pub task_id: u32,
    pub data: napi::bindgen_prelude::Buffer,
}

impl From<NapiTaskMessage> for TaskMessage {
    fn from(message: NapiTaskMessage) -> Self {
        let NapiTaskMessage { task_id, data } = message;
        TaskMessage {
            task_id: TaskId(task_id),
            // Copy out of the JS Buffer rather than retaining a napi reference
            // (`Bytes::from_owner`). Because `send_task_message` is a *sync*
            // `#[napi]` fn, this runs on the env thread, so the `Buffer` is
            // dropped here via a direct `napi_reference_unref`. It never crosses
            // to a tokio/turbo-tasks thread, so the global CustomGC
            // ThreadsafeFunction (napi-rs#3357) is never
            // invoked for our task payloads.
            data: Bytes::copy_from_slice(&data),
        }
    }
}

/// Receives the next message for this worker thread. Returns `null` once the worker was
/// terminated: it then stops receiving.
// Allow dead_code for test builds where napi exports are not entry points
#[allow(dead_code)]
#[napi]
async fn recv_task_message_in_worker(worker_id: u32) -> Option<NapiTaskMessage> {
    let (task_id, message) = WORKER_POOL_OPERATION
        .worker_channels
        .recv(WorkerId(worker_id))
        .await?;
    Some(NapiTaskMessage {
        task_id: task_id.0,
        data: Vec::from(message).into(),
    })
}

/// Sends a message from a worker thread to its task. A message for a task that already finished is
/// dropped.
// Allow dead_code for test builds where napi exports are not entry points
#[allow(dead_code)]
#[napi]
fn send_task_message(message: NapiTaskMessage) {
    WORKER_POOL_OPERATION.send_task_message(message.into())
}
