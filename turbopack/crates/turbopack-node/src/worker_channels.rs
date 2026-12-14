//! The channels of messages from Rust to the worker threads.
//!
//! A worker's channel is opened when its creation is registered, before the worker is launched,
//! and closed when the worker is terminated, exits on its own, or its creation fails. A receive
//! never opens a channel, so a worker that was already terminated can't recreate its channel: it
//! receives `None` and stops receiving.

use std::{pin::pin, sync::Arc};

use anyhow::Result;
use bytes::Bytes;
use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use tokio::sync::{
    Mutex as AsyncMutex, Notify,
    mpsc::{self, UnboundedReceiver, UnboundedSender},
};

use crate::{
    evaluate::WorkerExitedError,
    ids::{TaskId, WorkerId},
    task_channels::TaskChannel,
    worker_creation::{CreationWaiter, PendingCreations},
};

/// A message to a worker: `(task_id, data)`.
pub(crate) type WorkerMessage = (TaskId, Bytes);

/// Receives the next message from the task `task`, which runs on `worker`. Fails with a
/// [`WorkerExitedError`] if the worker exits or is terminated first, instead of waiting forever. A
/// message that was already delivered is still received.
pub(crate) async fn recv_task_message(task: &TaskChannel, worker: &WorkerChannel) -> Result<Bytes> {
    tokio::select! {
        biased;
        message = task.recv() => message,
        () = worker.closed() => Err(WorkerExitedError.into()),
    }
}

/// The channel of messages to one worker thread.
pub(crate) struct WorkerChannel {
    /// `None` once the channel is closed.
    sender: Mutex<Option<UnboundedSender<WorkerMessage>>>,
    receiver: AsyncMutex<UnboundedReceiver<WorkerMessage>>,
    /// Notified when the channel is closed.
    closed: Notify,
}

impl WorkerChannel {
    fn new() -> Self {
        let (sender, receiver) = mpsc::unbounded_channel();
        Self {
            sender: Mutex::new(Some(sender)),
            receiver: AsyncMutex::new(receiver),
            closed: Notify::new(),
        }
    }

    /// Fails with a [`WorkerExitedError`] once the channel is closed.
    pub(crate) fn send(&self, message: WorkerMessage) -> Result<()> {
        let sender = self.sender.lock();
        let Some(sender) = sender.as_ref() else {
            return Err(WorkerExitedError.into());
        };
        sender.send(message).map_err(|_| WorkerExitedError.into())
    }

    fn is_closed(&self) -> bool {
        self.sender.lock().is_none()
    }

    /// Completes once the channel is closed: the worker exited or is being terminated.
    pub(crate) async fn closed(&self) {
        let mut notified = pin!(self.closed.notified());
        // Registers for the notification before checking, so a close in between isn't missed.
        notified.as_mut().enable();
        if self.is_closed() {
            return;
        }
        notified.await;
    }

    /// Returns `None` once the channel is closed, also to a receive that is already waiting, and
    /// also instead of a message that was sent before the channel was closed.
    async fn recv(&self) -> Option<WorkerMessage> {
        let message = self.receiver.lock().await.recv().await?;
        if self.is_closed() {
            // Closed while this receive was waiting: the worker is being terminated.
            return None;
        }
        Some(message)
    }

    fn close(&self) {
        // The receiver holds no sender, so dropping this one ends the channel.
        self.sender.lock().take();
        self.closed.notify_waiters();
    }
}

/// The channels of the workers that are being created or are running, by worker id.
#[derive(Default)]
pub(crate) struct WorkerChannels {
    channels: Mutex<FxHashMap<WorkerId, Arc<WorkerChannel>>>,
}

impl WorkerChannels {
    /// Creates the [`PendingCreations`] for workers with channels here. A worker whose creation
    /// request was cancelled is terminated with [`Self::terminate`].
    pub(crate) fn pending_creations<O: Clone + 'static>(
        self: &Arc<Self>,
        terminate_thread: impl Fn(O, WorkerId) + Send + Sync + 'static,
    ) -> Arc<PendingCreations<O>> {
        let channels = self.clone();
        PendingCreations::new(move |options, id| channels.terminate(options, id, &terminate_thread))
    }

    /// Terminates the worker `id`: closes its channel, then stops its thread with
    /// `terminate_thread`. Closing first means that the worker receives nothing anymore, even
    /// before its thread is stopped.
    pub(crate) fn terminate<O>(
        &self,
        options: O,
        id: WorkerId,
        terminate_thread: impl FnOnce(O, WorkerId),
    ) {
        self.close(id);
        terminate_thread(options, id);
    }
    /// Registers a request to create a worker, and opens the worker's channel before it's
    /// launched.
    pub(crate) fn register_creation<O: Clone>(
        &self,
        pending: &Arc<PendingCreations<O>>,
        options: O,
    ) -> Result<CreationWaiter<O>> {
        let waiter = pending.register(options)?;
        self.channels
            .lock()
            .insert(waiter.id(), Arc::new(WorkerChannel::new()));
        Ok(waiter)
    }

    /// Removes a creation request that could not be started, and closes its channel.
    pub(crate) fn rollback_creation<O: Clone>(&self, pending: &PendingCreations<O>, id: WorkerId) {
        pending.rollback(id);
        self.close(id);
    }

    /// Fails the creation of a worker that failed before it was ready, see
    /// [`PendingCreations::failed`]. When the request was still pending, even if it was
    /// cancelled, its channel is closed too.
    pub(crate) fn creation_failed<O: Clone>(
        &self,
        pending: &PendingCreations<O>,
        id: WorkerId,
        reason: String,
    ) -> bool {
        let handled = pending.failed(id, reason);
        if handled {
            self.close(id);
        }
        handled
    }

    /// Handles the exit of a worker thread that was already ready, e.g. because it called
    /// `process.exit()`: closes its channel, which fails the operations waiting on the worker.
    /// Does nothing if the worker was already terminated.
    pub(crate) fn worker_exited(&self, id: WorkerId) {
        self.close(id);
    }

    /// Whether the worker `id` can still be used: its channel is open.
    pub(crate) fn is_open(&self, id: WorkerId) -> bool {
        self.channels.lock().contains_key(&id)
    }

    /// Removes and closes the channel of the worker `id`: its waiting and later receives return
    /// `None`, also instead of messages that were already sent, sends to it fail, and
    /// [`WorkerChannel::closed`] completes.
    pub(crate) fn close(&self, id: WorkerId) {
        if let Some(channel) = self.channels.lock().remove(&id) {
            channel.close();
        }
    }

    /// The channel of the worker `id`, unless it was closed or never opened.
    pub(crate) fn get(&self, id: WorkerId) -> Option<Arc<WorkerChannel>> {
        self.channels.lock().get(&id).cloned()
    }

    /// Receives the next message for the worker `id`. Returns `None` when the worker was
    /// terminated, or its channel was never opened.
    pub(crate) async fn recv(&self, id: WorkerId) -> Option<WorkerMessage> {
        self.get(id)?.recv().await
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.channels.lock().len()
    }
}

#[cfg(test)]
mod tests {
    use std::{
        future::Future,
        pin::pin,
        sync::{
            Arc, Mutex,
            atomic::{AtomicBool, Ordering},
        },
        task::{Context, Poll, Wake, Waker},
    };

    use bytes::Bytes;
    use futures::{FutureExt, poll};

    use super::{WorkerChannels, WorkerMessage, recv_task_message};
    use crate::{
        evaluate::WorkerExitedError,
        ids::{TaskId, WorkerId},
        task_channels::TaskChannelMap,
        worker_creation::PendingCreations,
    };

    /// Records whether it was woken.
    #[derive(Default)]
    struct RecordingWaker {
        woken: AtomicBool,
    }

    impl Wake for RecordingWaker {
        fn wake(self: Arc<Self>) {
            self.woken.store(true, Ordering::SeqCst);
        }
    }

    /// The workers whose thread termination was scheduled, and whether their channel was already
    /// closed at that point.
    type Terminated = Arc<Mutex<Vec<(WorkerId, bool)>>>;

    struct Setup {
        channels: Arc<WorkerChannels>,
        pending: Arc<PendingCreations<&'static str>>,
        terminated: Terminated,
    }

    /// Wires the channels and pending creations like production does, with a fake thread
    /// termination that only records that it was scheduled. The JS worker keeps running until
    /// then.
    fn setup() -> Setup {
        let channels = Arc::new(WorkerChannels::default());
        let terminated = Terminated::default();
        let pending = channels.pending_creations({
            let channels = channels.clone();
            let terminated = terminated.clone();
            move |_, id| {
                let closed = channels.get(id).is_none();
                terminated.lock().unwrap().push((id, closed));
            }
        });
        Setup {
            channels,
            pending,
            terminated,
        }
    }

    impl Setup {
        fn terminated(&self) -> Vec<(WorkerId, bool)> {
            self.terminated.lock().unwrap().clone()
        }
    }

    /// Receives without waiting: fails if the receive is pending.
    fn recv_now(channels: &WorkerChannels, id: WorkerId) -> Option<WorkerMessage> {
        channels
            .recv(id)
            .now_or_never()
            .expect("the receive should not wait")
    }

    fn message(task_id: u32) -> WorkerMessage {
        (TaskId(task_id), Bytes::from_static(b"task"))
    }

    #[tokio::test]
    async fn delivers_messages_to_a_created_worker_until_it_is_terminated() {
        let s = setup();
        let waiter = s.channels.register_creation(&s.pending, "pool").unwrap();
        let id = waiter.id();
        s.pending.created(id);
        assert_eq!(waiter.wait().await.unwrap(), id);

        let channel = s.channels.get(id).unwrap();
        channel.send(message(1)).unwrap();
        assert_eq!(recv_now(&s.channels, id), Some(message(1)));
        assert!(s.terminated().is_empty());

        s.channels.terminate("pool", id, |_, id| {
            s.terminated
                .lock()
                .unwrap()
                .push((id, s.channels.get(id).is_none()))
        });
        assert_eq!(s.terminated(), [(id, true)]);
        assert_eq!(recv_now(&s.channels, id), None);
        assert!(channel.send(message(2)).is_err());
        assert_eq!(s.channels.len(), 0);
    }

    #[tokio::test]
    async fn closing_wakes_a_waiting_receive() {
        let s = setup();
        let waiter = s.channels.register_creation(&s.pending, "pool").unwrap();
        let id = waiter.id();
        s.pending.created(id);
        waiter.wait().await.unwrap();

        let mut receive = pin!(s.channels.recv(id));
        assert!(poll!(&mut receive).is_pending());
        s.channels.close(id);

        assert_eq!(poll!(&mut receive), std::task::Poll::Ready(None));
        assert_eq!(s.channels.len(), 0);
    }

    #[tokio::test]
    async fn a_waiting_receive_gets_no_message_that_was_sent_before_closing() {
        let s = setup();
        let waiter = s.channels.register_creation(&s.pending, "pool").unwrap();
        let id = waiter.id();
        s.pending.created(id);
        waiter.wait().await.unwrap();

        let channel = s.channels.get(id).unwrap();
        let mut receive = pin!(s.channels.recv(id));
        assert!(poll!(&mut receive).is_pending());
        // A message is buffered, but the worker is terminated before the receive wakes up.
        channel.send(message(1)).unwrap();
        s.channels.close(id);

        assert_eq!(poll!(&mut receive), std::task::Poll::Ready(None));
        // Not to a receive on the channel either.
        let mut channel_receive = pin!(channel.recv());
        assert_eq!(poll!(&mut channel_receive), std::task::Poll::Ready(None));
    }

    #[tokio::test]
    async fn a_cancelled_creation_closes_the_channel_before_the_worker_receives() {
        let s = setup();
        let waiter = s.channels.register_creation(&s.pending, "pool").unwrap();
        let id = waiter.id();
        assert_eq!(s.channels.len(), 1);

        // The acquire is cancelled. Then the worker reports itself, which schedules its
        // termination, and starts receiving while its thread still runs.
        drop(waiter);
        s.pending.created(id);
        assert_eq!(s.terminated(), [(id, true)]);
        assert_eq!(recv_now(&s.channels, id), None);

        // The receive didn't recreate the channel.
        assert_eq!(s.channels.len(), 0);
        assert!(s.channels.get(id).is_none());
    }

    #[tokio::test]
    async fn cancelling_after_the_worker_was_sent_wakes_its_receive() {
        let s = setup();
        let waiter = s.channels.register_creation(&s.pending, "pool").unwrap();
        let id = waiter.id();
        s.pending.created(id);

        let mut receive = pin!(s.channels.recv(id));
        assert!(poll!(&mut receive).is_pending());
        // Cancelled before the acquire received the worker.
        drop(waiter);

        assert_eq!(s.terminated(), [(id, true)]);
        assert_eq!(poll!(&mut receive), std::task::Poll::Ready(None));
        assert_eq!(s.channels.len(), 0);
    }

    #[tokio::test]
    async fn failed_and_rolled_back_creations_close_the_channel() {
        let s = setup();

        let failed = s.channels.register_creation(&s.pending, "pool").unwrap();
        let failed_id = failed.id();
        assert!(
            s.channels
                .creation_failed(&s.pending, failed_id, "boom".into())
        );
        assert!(failed.wait().await.is_err());

        let cancelled = s.channels.register_creation(&s.pending, "pool").unwrap();
        let cancelled_id = cancelled.id();
        drop(cancelled);
        assert!(
            s.channels
                .creation_failed(&s.pending, cancelled_id, "boom".into())
        );

        let rolled_back = s.channels.register_creation(&s.pending, "pool").unwrap();
        s.channels.rollback_creation(&s.pending, rolled_back.id());

        // Failed workers are gone already, so they aren't terminated.
        assert!(s.terminated().is_empty());
        assert_eq!(s.channels.len(), 0);
        for id in [failed_id, cancelled_id] {
            assert_eq!(recv_now(&s.channels, id), None);
        }
        assert_eq!(s.channels.len(), 0);
    }

    #[tokio::test]
    async fn an_unknown_worker_receives_nothing_and_creates_no_channel() {
        let channels = WorkerChannels::default();
        assert_eq!(recv_now(&channels, WorkerId(42)), None);
        assert_eq!(channels.len(), 0);
    }

    /// Creates a worker and waits until it's ready.
    async fn ready_worker(s: &Setup) -> WorkerId {
        let waiter = s.channels.register_creation(&s.pending, "pool").unwrap();
        let id = waiter.id();
        s.pending.created(id);
        waiter.wait().await.unwrap();
        id
    }

    #[tokio::test]
    async fn an_exit_fails_a_task_waiting_for_its_worker() {
        let s = setup();
        let id = ready_worker(&s).await;
        let worker = s.channels.get(id).unwrap();
        let tasks = Arc::new(TaskChannelMap::default());
        let task = tasks.open(TaskId(1));
        worker.send(message(1)).unwrap();

        let mut reply = pin!(recv_task_message(&task, &worker));
        let waker = Arc::new(RecordingWaker::default());
        let task_waker = Waker::from(waker.clone());
        let mut task_context = Context::from_waker(&task_waker);
        assert!(reply.as_mut().poll(&mut task_context).is_pending());
        // The worker thread exits in the middle of the task, which wakes the waiting task.
        s.channels.worker_exited(id);
        assert!(waker.woken.load(Ordering::SeqCst));

        let Poll::Ready(Err(error)) = reply.as_mut().poll(&mut task_context) else {
            panic!("the task should fail");
        };
        assert!(error.is::<WorkerExitedError>());
        assert!(!s.channels.is_open(id));
        assert!(worker.send(message(2)).is_err());
        // It's not terminated: the thread is gone already.
        assert!(s.terminated().is_empty());
    }

    #[tokio::test]
    async fn a_task_on_a_worker_that_already_exited_fails_right_away() {
        let s = setup();
        let id = ready_worker(&s).await;
        let worker = s.channels.get(id).unwrap();
        s.channels.worker_exited(id);

        let tasks = Arc::new(TaskChannelMap::default());
        let task = tasks.open(TaskId(1));
        assert!(
            recv_task_message(&task, &worker)
                .now_or_never()
                .expect("the receive should not wait")
                .unwrap_err()
                .is::<WorkerExitedError>()
        );
        assert!(
            worker
                .send(message(1))
                .unwrap_err()
                .is::<WorkerExitedError>()
        );
        assert!(s.channels.get(id).is_none());
    }

    #[tokio::test]
    async fn a_reply_sent_before_the_exit_is_still_received() {
        let s = setup();
        let id = ready_worker(&s).await;
        let worker = s.channels.get(id).unwrap();
        let tasks = Arc::new(TaskChannelMap::default());
        let task = tasks.open(TaskId(1));

        assert!(tasks.send(TaskId(1), Bytes::from_static(b"end")));
        s.channels.worker_exited(id);
        let reply = recv_task_message(&task, &worker)
            .now_or_never()
            .expect("the receive should not wait");
        assert_eq!(reply.unwrap(), "end");
    }
}
