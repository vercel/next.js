use std::{cmp::Ordering, collections::BinaryHeap, pin::pin, sync::Arc};

use parking_lot::Mutex;
use tokio::{sync::Notify, time::Instant};

use crate::{
    backend::NodePoolOptions,
    idle_timeout::{ExpiredIdle, Idle, IdleQueue, extract_expired},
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
/// Dropping the queue drops its items, and wakes the idle reaper so that it ends.
pub(super) struct IdleHeapQueue<T> {
    heap: Mutex<BinaryHeap<Idle<T>>>,
    /// Notified when an item is pushed and when the queue is dropped. Both [`Self::pop`] and the
    /// idle reaper (see [`IdleQueue::idle_changed`]) wait on it.
    idle_changed: Arc<Notify>,
}

impl<T> Drop for IdleHeapQueue<T> {
    fn drop(&mut self) {
        // The idle reaper only holds a weak reference to the queue: wake it so that it notices the
        // queue is gone and ends. The queued items are dropped with the heap.
        self.idle_changed.notify_waiters();
    }
}

impl<T: Ord> IdleHeapQueue<T> {
    pub(super) fn new() -> Self {
        Self {
            heap: Mutex::new(BinaryHeap::new()),
            idle_changed: Arc::new(Notify::new()),
        }
    }

    /// Queues `item`.
    pub(super) fn push(&self, item: T) {
        self.heap.lock().push(Idle::now(item));
        self.idle_changed.notify_waiters();
    }

    /// Waits for an item and takes it out of the queue.
    ///
    /// Every waiting `pop` is woken when an item is pushed. One of them takes it, and the others
    /// wait again.
    pub(super) async fn pop(&self) -> T {
        loop {
            let mut notified = pin!(self.idle_changed.notified());
            // Register before checking the heap, so that a push between the check and the await
            // isn't missed.
            notified.as_mut().enable();
            if let Some(Idle { item, .. }) = self.heap.lock().pop() {
                return item;
            }
            notified.await;
        }
    }
}

impl<T: Ord + Send + 'static> IdleQueue for IdleHeapQueue<T> {
    type Item = T;

    /// Keeps the `min_idle` greatest items, which [`Self::pop`] hands out first.
    fn expire_idle(&self, options: &NodePoolOptions, now: Instant) -> Option<ExpiredIdle<T>> {
        let mut heap = self.heap.lock();
        // `pop` takes items under the same lock, so every item in the heap is free to expire.
        let kept: Vec<_> = (0..options.min_idle).map_while(|_| heap.pop()).collect();
        // Neither conversion allocates: the heap is a `Vec` in heap order.
        let mut items = std::mem::take(&mut *heap).into_vec();
        let expirable = items.len();
        let expired = extract_expired(&mut items, expirable, options.idle_timeout, now);
        *heap = BinaryHeap::from(items);
        heap.extend(kept);
        Some(expired)
    }

    fn idle_changed(&self) -> &Arc<Notify> {
        &self.idle_changed
    }
}

#[cfg(test)]
mod tests {
    use std::{sync::Arc, time::Duration};

    use tokio::{
        sync::mpsc,
        task::JoinSet,
        time::{Instant, timeout},
    };

    use super::IdleHeapQueue;
    use crate::{
        backend::NodePoolOptions,
        idle_timeout::{ExpiredIdle, IdleQueue, spawn_idle_reaper},
    };

    const WAIT: Duration = Duration::from_secs(10);

    #[tokio::test]
    async fn pop_hands_out_the_greatest_item_first() {
        let queue = IdleHeapQueue::new();
        queue.push(1);
        queue.push(3);
        queue.push(2);
        assert_eq!(queue.pop().await, 3);
        assert_eq!(queue.pop().await, 2);
        assert_eq!(queue.pop().await, 1);
    }

    #[tokio::test]
    async fn expire_keeps_the_min_idle_greatest_items() {
        let queue = IdleHeapQueue::new();
        for item in [2, 4, 1, 3] {
            queue.push(item);
        }
        let options = NodePoolOptions {
            idle_timeout: Duration::from_secs(1),
            min_idle: 2,
        };
        let ExpiredIdle {
            mut expired,
            next_expiry,
        } = queue
            .expire_idle(&options, Instant::now() + Duration::from_secs(2))
            .unwrap();
        expired.sort_unstable();
        assert_eq!(expired, vec![1, 2]);
        assert_eq!(next_expiry, None);
        assert_eq!(queue.pop().await, 4);
        assert_eq!(queue.pop().await, 3);
    }

    #[tokio::test(flavor = "multi_thread", worker_threads = 4)]
    async fn every_waiting_pop_gets_a_pushed_item() {
        const COUNT: usize = 64;
        let queue = Arc::new(IdleHeapQueue::new());
        let mut pops = JoinSet::new();
        for _ in 0..COUNT {
            let queue = queue.clone();
            pops.spawn(async move { queue.pop().await });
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
    async fn dropping_the_queue_ends_the_idle_reaper() {
        let queue = Arc::new(IdleHeapQueue::<u32>::new());
        let options = NodePoolOptions {
            idle_timeout: Duration::ZERO,
            min_idle: 0,
        };
        // The reaper task owns `on_expired`, and with it `expired_tx`, until it ends.
        let (expired_tx, mut expired_rx) = mpsc::unbounded_channel();
        spawn_idle_reaper(&queue, options, move |expired| {
            expired_tx.send(expired).unwrap();
        });
        queue.push(1);
        // Once the reaper has expired the item, nothing else can expire, so it waits without a
        // deadline until it is notified.
        assert_eq!(
            timeout(WAIT, expired_rx.recv()).await.unwrap(),
            Some(vec![1])
        );

        drop(queue);
        assert_eq!(
            timeout(WAIT, expired_rx.recv())
                .await
                .expect("the idle reaper is still running after the queue was dropped"),
            None
        );
    }
}
