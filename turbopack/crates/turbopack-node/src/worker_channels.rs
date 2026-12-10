//! The channels of messages from Rust to the worker threads.
//!
//! A worker's channel is opened when its creation is registered, before the worker is launched,
//! and closed when the worker is terminated or its creation fails. A receive never opens a
//! channel, so a worker that was already terminated can't recreate its channel: it receives `None`
//! and stops receiving.

use std::sync::Arc;

use anyhow::{Result, anyhow, bail};
use bytes::Bytes;
use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use tokio::sync::{
    Mutex as AsyncMutex,
    mpsc::{self, UnboundedReceiver, UnboundedSender},
};

use crate::worker_creation::{CreationWaiter, PendingCreations};

/// A message to a worker: `(task_id, data)`.
pub(crate) type WorkerMessage = (u32, Bytes);

/// The channel of messages to one worker thread.
pub(crate) struct WorkerChannel {
    /// `None` once the channel is closed.
    sender: Mutex<Option<UnboundedSender<WorkerMessage>>>,
    receiver: AsyncMutex<UnboundedReceiver<WorkerMessage>>,
}

impl WorkerChannel {
    fn new() -> Self {
        let (sender, receiver) = mpsc::unbounded_channel();
        Self {
            sender: Mutex::new(Some(sender)),
            receiver: AsyncMutex::new(receiver),
        }
    }

    /// Fails once the channel is closed.
    pub(crate) fn send(&self, message: WorkerMessage) -> Result<()> {
        let sender = self.sender.lock();
        let Some(sender) = sender.as_ref() else {
            bail!("the worker was terminated");
        };
        sender
            .send(message)
            .map_err(|_| anyhow!("the worker was terminated"))
    }

    /// Returns `None` once the channel is closed, also to a receive that is already waiting.
    async fn recv(&self) -> Option<WorkerMessage> {
        self.receiver.lock().await.recv().await
    }

    fn close(&self) {
        // The receiver holds no sender, so dropping this one ends the channel.
        self.sender.lock().take();
    }
}

/// The channels of the workers that are being created or are running, by worker id.
#[derive(Default)]
pub(crate) struct WorkerChannels {
    channels: Mutex<FxHashMap<u32, Arc<WorkerChannel>>>,
}

impl WorkerChannels {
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
    pub(crate) fn rollback_creation<O: Clone>(&self, pending: &PendingCreations<O>, id: u32) {
        pending.rollback(id);
        self.close(id);
    }

    /// Fails the creation of a worker that failed before it was ready, see
    /// [`PendingCreations::failed`]. When the request was still pending, even if it was
    /// cancelled, its channel is closed too.
    pub(crate) fn creation_failed<O: Clone>(
        &self,
        pending: &PendingCreations<O>,
        id: u32,
        reason: String,
    ) -> bool {
        let handled = pending.failed(id, reason);
        if handled {
            self.close(id);
        }
        handled
    }

    /// Removes and closes the channel of the worker `id`: its waiting and later receives return
    /// `None`, and sends to it fail.
    pub(crate) fn close(&self, id: u32) {
        if let Some(channel) = self.channels.lock().remove(&id) {
            channel.close();
        }
    }

    /// The channel of the worker `id`, unless it was closed or never opened.
    pub(crate) fn get(&self, id: u32) -> Option<Arc<WorkerChannel>> {
        self.channels.lock().get(&id).cloned()
    }

    /// Receives the next message for the worker `id`. Returns `None` when the worker was
    /// terminated, or its channel was never opened.
    pub(crate) async fn recv(&self, id: u32) -> Option<WorkerMessage> {
        self.get(id)?.recv().await
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.channels.lock().len()
    }
}

#[cfg(test)]
mod tests {
    use std::{sync::Arc, time::Duration};

    use bytes::Bytes;
    use tokio::time::timeout;

    use super::{WorkerChannels, WorkerMessage};
    use crate::worker_creation::PendingCreations;

    /// Receives without waiting for a message: fails if the receive would wait.
    async fn recv_now(channels: &WorkerChannels, id: u32) -> Option<WorkerMessage> {
        timeout(Duration::from_secs(1), channels.recv(id))
            .await
            .expect("the receive should not wait")
    }

    /// `PendingCreations` that close a cancelled creation's channel. In production, the worker is
    /// terminated, which closes its channel.
    fn setup() -> (Arc<WorkerChannels>, Arc<PendingCreations<&'static str>>) {
        let channels = Arc::new(WorkerChannels::default());
        let pending = PendingCreations::new({
            let channels = channels.clone();
            move |_, id| channels.close(id)
        });
        (channels, pending)
    }

    #[tokio::test]
    async fn delivers_messages_to_a_created_worker_until_it_is_terminated() {
        let (channels, pending) = setup();
        let waiter = channels.register_creation(&pending, "pool").unwrap();
        let id = waiter.id();
        pending.created(id);
        assert_eq!(waiter.wait().await.unwrap(), id);

        let channel = channels.get(id).unwrap();
        channel.send((1, Bytes::from_static(b"task"))).unwrap();
        assert_eq!(
            recv_now(&channels, id).await,
            Some((1, Bytes::from_static(b"task")))
        );

        channels.close(id);
        assert_eq!(recv_now(&channels, id).await, None);
        assert!(channel.send((2, Bytes::new())).is_err());
        assert_eq!(channels.len(), 0);
    }

    #[tokio::test]
    async fn closing_wakes_a_waiting_receive() {
        let (channels, pending) = setup();
        let waiter = channels.register_creation(&pending, "pool").unwrap();
        let id = waiter.id();
        pending.created(id);
        waiter.wait().await.unwrap();

        let receive = tokio::spawn({
            let channels = channels.clone();
            async move { channels.recv(id).await }
        });
        tokio::task::yield_now().await;
        channels.close(id);

        let received = timeout(Duration::from_secs(1), receive).await.unwrap();
        assert_eq!(received.unwrap(), None);
        assert_eq!(channels.len(), 0);
    }

    #[tokio::test]
    async fn a_cancelled_creation_closes_the_channel_before_the_worker_receives() {
        let (channels, pending) = setup();
        let waiter = channels.register_creation(&pending, "pool").unwrap();
        let id = waiter.id();
        assert_eq!(channels.len(), 1);

        // The acquire is cancelled. Then the worker reports itself, and starts receiving after its
        // termination was queued.
        drop(waiter);
        pending.created(id);
        assert_eq!(channels.len(), 0);
        assert_eq!(recv_now(&channels, id).await, None);

        // The receive didn't recreate the channel.
        assert_eq!(channels.len(), 0);
        assert!(channels.get(id).is_none());
    }

    #[tokio::test]
    async fn cancelling_after_the_worker_was_sent_wakes_its_receive() {
        let (channels, pending) = setup();
        let waiter = channels.register_creation(&pending, "pool").unwrap();
        let id = waiter.id();
        pending.created(id);

        let receive = tokio::spawn({
            let channels = channels.clone();
            async move { channels.recv(id).await }
        });
        tokio::task::yield_now().await;
        // Cancelled before the acquire received the worker.
        drop(waiter);

        let received = timeout(Duration::from_secs(1), receive).await.unwrap();
        assert_eq!(received.unwrap(), None);
        assert_eq!(channels.len(), 0);
    }

    #[tokio::test]
    async fn failed_and_rolled_back_creations_close_the_channel() {
        let (channels, pending) = setup();

        let failed = channels.register_creation(&pending, "pool").unwrap();
        let failed_id = failed.id();
        assert!(channels.creation_failed(&pending, failed_id, "boom".into()));
        assert!(failed.wait().await.is_err());

        let cancelled = channels.register_creation(&pending, "pool").unwrap();
        let cancelled_id = cancelled.id();
        drop(cancelled);
        assert!(channels.creation_failed(&pending, cancelled_id, "boom".into()));

        let rolled_back = channels.register_creation(&pending, "pool").unwrap();
        channels.rollback_creation(&pending, rolled_back.id());

        assert_eq!(channels.len(), 0);
        for id in [failed_id, cancelled_id] {
            assert_eq!(recv_now(&channels, id).await, None);
        }
        assert_eq!(channels.len(), 0);
    }

    #[tokio::test]
    async fn an_unknown_worker_receives_nothing_and_creates_no_channel() {
        let channels = WorkerChannels::default();
        assert_eq!(recv_now(&channels, 42).await, None);
        assert_eq!(channels.len(), 0);
    }
}
