//! The channels of messages from the worker threads to the operations' tasks in Rust.
//!
//! A task's channel is open while its [`TaskChannel`] exists. A message for a task whose channel
//! is not open, e.g. because its operation was cancelled while the worker was still evaluating,
//! is dropped. It never opens a channel, so nothing keeps it without a receiver.

use std::sync::Arc;

use anyhow::{Result, anyhow};
use bytes::Bytes;
use parking_lot::Mutex;
use rustc_hash::FxHashMap;
use tokio::sync::{
    Mutex as AsyncMutex,
    mpsc::{self, UnboundedReceiver, UnboundedSender},
};

use crate::ids::TaskId;

struct Channel {
    sender: UnboundedSender<Bytes>,
    receiver: AsyncMutex<UnboundedReceiver<Bytes>>,
}

/// The open task channels, by task id.
#[derive(Default)]
pub(crate) struct TaskChannelMap {
    channels: Mutex<FxHashMap<TaskId, Arc<Channel>>>,
}

impl TaskChannelMap {
    /// Opens the channel of the task `task_id`, until the returned [`TaskChannel`] is dropped.
    pub(crate) fn open(self: &Arc<Self>, task_id: TaskId) -> TaskChannel {
        let (sender, receiver) = mpsc::unbounded_channel();
        let channel = Arc::new(Channel {
            sender,
            receiver: AsyncMutex::new(receiver),
        });
        self.channels.lock().insert(task_id, channel.clone());
        TaskChannel {
            channels: self.clone(),
            task_id,
            channel,
        }
    }

    /// Delivers a message to the task `task_id`. Returns `false`, and drops the message, when the
    /// task's channel is not open.
    pub(crate) fn send(&self, task_id: TaskId, message: Bytes) -> bool {
        let Some(channel) = self.channels.lock().get(&task_id).cloned() else {
            return false;
        };
        // The channel holds its receiver, so this can't fail.
        channel.sender.send(message).is_ok()
    }

    #[cfg(test)]
    fn len(&self) -> usize {
        self.channels.lock().len()
    }
}

/// The open channel of one task. Dropping it closes the channel.
pub(crate) struct TaskChannel {
    channels: Arc<TaskChannelMap>,
    task_id: TaskId,
    channel: Arc<Channel>,
}

impl TaskChannel {
    /// Receives the next message for this task.
    pub(crate) async fn recv(&self) -> Result<Bytes> {
        self.channel
            .receiver
            .lock()
            .await
            .recv()
            .await
            .ok_or_else(|| anyhow!("the channel of task {} was closed", self.task_id))
    }
}

impl Drop for TaskChannel {
    fn drop(&mut self) {
        let mut channels = self.channels.channels.lock();
        // Don't close another channel that was opened with the same task id.
        if channels
            .get(&self.task_id)
            .is_some_and(|channel| Arc::ptr_eq(channel, &self.channel))
        {
            channels.remove(&self.task_id);
        }
    }
}

#[cfg(test)]
mod tests {
    use std::{pin::pin, sync::Arc, task::Poll};

    use bytes::Bytes;
    use futures::{FutureExt, poll};

    use super::TaskChannelMap;
    use crate::ids::TaskId;

    const TASK: TaskId = TaskId(1);
    const OTHER_TASK: TaskId = TaskId(2);

    #[tokio::test]
    async fn delivers_messages_to_an_open_task() {
        let channels = Arc::new(TaskChannelMap::default());
        let task = channels.open(TASK);

        assert!(channels.send(TASK, Bytes::from_static(b"a")));
        assert!(channels.send(TASK, Bytes::from_static(b"b")));
        assert_eq!(task.recv().now_or_never().unwrap().unwrap(), "a");
        assert_eq!(task.recv().now_or_never().unwrap().unwrap(), "b");
    }

    #[tokio::test]
    async fn wakes_a_waiting_receive() {
        let channels = Arc::new(TaskChannelMap::default());
        let task = channels.open(TASK);

        let mut receive = pin!(task.recv());
        assert!(poll!(&mut receive).is_pending());
        assert!(channels.send(TASK, Bytes::from_static(b"a")));
        let Poll::Ready(received) = poll!(&mut receive) else {
            panic!("the receive should be woken");
        };
        assert_eq!(received.unwrap(), "a");
    }

    #[tokio::test]
    async fn drops_a_response_to_a_finished_task() {
        let channels = Arc::new(TaskChannelMap::default());
        let task = channels.open(TASK);
        // The operation is cancelled while the worker is still evaluating, then the worker
        // responds.
        drop(task);
        assert_eq!(channels.len(), 0);

        assert!(!channels.send(TASK, Bytes::from_static(b"late")));
        assert_eq!(channels.len(), 0);
    }

    #[tokio::test]
    async fn drops_a_message_to_an_unknown_task() {
        let channels = Arc::new(TaskChannelMap::default());
        let other = channels.open(OTHER_TASK);

        assert!(!channels.send(TASK, Bytes::from_static(b"unknown")));
        assert_eq!(channels.len(), 1);
        // Other tasks are unaffected.
        assert!(channels.send(OTHER_TASK, Bytes::from_static(b"a")));
        assert_eq!(other.recv().now_or_never().unwrap().unwrap(), "a");
    }

    #[tokio::test]
    async fn closing_a_replaced_channel_keeps_the_new_one() {
        let channels = Arc::new(TaskChannelMap::default());
        let old = channels.open(TASK);
        let new = channels.open(TASK);
        drop(old);

        assert!(channels.send(TASK, Bytes::from_static(b"a")));
        assert_eq!(new.recv().now_or_never().unwrap().unwrap(), "a");
        drop(new);
        assert_eq!(channels.len(), 0);
    }
}
