use std::{cmp::Ordering, collections::BinaryHeap, pin::pin, sync::Arc};

use anyhow::{Result, bail};
use parking_lot::Mutex;
use tokio::{sync::Notify, time::Instant};

use crate::idle_timeout::{
    ExpiredIdle, Idle, IdleQueue, NodePoolOptions, SplitIdle, split_expired,
};

// Queued items are ordered by the item only, not by the time they became idle.
impl<T: Ord> Ord for Idle<T> {
    fn cmp(&self, other: &Self) -> Ordering {
        self.item.cmp(&other.item)
    }
}

impl<T: Ord> PartialOrd for Idle<T> {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

impl<T: Ord> PartialEq for Idle<T> {
    fn eq(&self, other: &Self) -> bool {
        self.cmp(other) == Ordering::Equal
    }
}

impl<T: Ord> Eq for Idle<T> {}

/// A queue of idle items that hands out the greatest item first.
///
/// The queue can be [closed](Self::close): this drops every queued item, and items pushed
/// afterwards are dropped immediately instead of being queued.
pub(super) struct HeapQueue<T> {
    /// `None` once the queue is closed.
    heap: Mutex<Option<BinaryHeap<Idle<T>>>>,
    /// Notified when an item is pushed and when the queue is closed. Both [`Self::pop`] and the
    /// idle reaper (see [`IdleQueue::idle_changed`]) wait on it.
    idle_changed: Arc<Notify>,
}

impl<T: Ord> HeapQueue<T> {
    pub(super) fn new() -> Self {
        Self {
            heap: Mutex::new(Some(BinaryHeap::new())),
            idle_changed: Arc::new(Notify::new()),
        }
    }

    /// Queues `item`. If the queue is closed, `item` is dropped instead.
    pub(super) fn push(&self, item: T) {
        {
            let mut heap = self.heap.lock();
            let Some(heap) = heap.as_mut() else {
                return;
            };
            heap.push(Idle::now(item));
        }
        self.idle_changed.notify_waiters();
    }

    /// Waits for an item and takes it out of the queue. Fails once the queue is closed.
    ///
    /// Every waiting `pop` is woken when an item is pushed. One of them takes it, and the others
    /// wait again.
    pub(super) async fn pop(&self) -> Result<T> {
        loop {
            let mut notified = pin!(self.idle_changed.notified());
            // Register before checking the heap, so that a push between the check and the await
            // isn't missed.
            notified.as_mut().enable();
            match self.heap.lock().as_mut() {
                None => bail!("the idle queue was closed"),
                Some(heap) => {
                    if let Some(Idle { item, .. }) = heap.pop() {
                        return Ok(item);
                    }
                }
            }
            notified.await;
        }
    }

    /// Closes the queue: drops every queued item and makes [`Self::push`] drop the items it is
    /// given from now on.
    pub(super) fn close(&self) {
        let items = self.heap.lock().take();
        self.idle_changed.notify_waiters();
        // Drop the items outside of the lock.
        drop(items);
    }
}

impl<T: Ord + Send + 'static> IdleQueue for HeapQueue<T> {
    type Item = T;

    /// Keeps the greatest items, which [`Self::pop`] hands out first.
    fn expire_idle(&self, options: &NodePoolOptions, now: Instant) -> Option<ExpiredIdle<T>> {
        let mut heap = self.heap.lock();
        let heap = heap.as_mut()?;
        // `pop` takes items under the same lock, so every item in the heap is free to expire.
        let SplitIdle {
            expired,
            kept,
            next_expiry,
        } = split_expired(std::mem::take(heap).into_sorted_vec(), options, now);
        heap.extend(kept);
        Some(ExpiredIdle {
            expired: expired.into_iter().map(|idle| idle.item).collect(),
            next_expiry,
        })
    }

    fn idle_changed(&self) -> &Arc<Notify> {
        &self.idle_changed
    }
}

#[cfg(test)]
mod tests {
    use std::{sync::Arc, time::Duration};

    use tokio::{task::JoinSet, time::timeout};

    use super::HeapQueue;

    const WAIT: Duration = Duration::from_secs(10);

    #[tokio::test]
    async fn pop_hands_out_the_greatest_item_first() {
        let queue = HeapQueue::new();
        queue.push(1);
        queue.push(3);
        queue.push(2);
        assert_eq!(queue.pop().await.unwrap(), 3);
        assert_eq!(queue.pop().await.unwrap(), 2);
        assert_eq!(queue.pop().await.unwrap(), 1);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn every_waiting_pop_gets_a_pushed_item() {
        const COUNT: usize = 64;
        let queue = Arc::new(HeapQueue::new());
        let mut pops = JoinSet::new();
        for _ in 0..COUNT {
            let queue = queue.clone();
            pops.spawn(async move { queue.pop().await.unwrap() });
        }
        for item in 0..COUNT {
            queue.push(item);
            tokio::task::yield_now().await;
        }
        let mut items = timeout(WAIT, pops.join_all()).await.unwrap();
        items.sort();
        assert_eq!(items, (0..COUNT).collect::<Vec<_>>());
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn close_fails_waiting_pops() {
        let queue = Arc::new(HeapQueue::<u32>::new());
        let pop = tokio::spawn({
            let queue = queue.clone();
            async move { queue.pop().await }
        });
        tokio::task::yield_now().await;
        queue.close();
        assert!(timeout(WAIT, pop).await.unwrap().unwrap().is_err());
        // Items pushed after closing are dropped instead of being queued.
        queue.push(1);
        assert!(queue.pop().await.is_err());
    }
}
