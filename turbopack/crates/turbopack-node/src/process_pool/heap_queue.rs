use std::collections::BinaryHeap;

use anyhow::{Result, bail};
use parking_lot::Mutex;
use tokio::sync::Semaphore;

/// A queue of idle items that hands out the greatest item first.
///
/// The queue can be [closed](Self::close): this drops every queued item, and items pushed
/// afterwards are dropped immediately instead of being queued.
///
/// The queue also has a generation, which [`Self::discard_all`] increments. Items are only queued
/// for the current generation, so the queue only contains items of the current generation.
pub(super) struct HeapQueue<T> {
    state: Mutex<HeapQueueState<T>>,
    /// One permit per queued item. Closed together with the queue.
    semaphore: Semaphore,
}

struct HeapQueueState<T> {
    /// `None` once the queue is closed.
    heap: Option<BinaryHeap<T>>,
    generation: u64,
}

impl<T: Ord> HeapQueue<T> {
    pub(super) fn new() -> Self {
        Self {
            state: Mutex::new(HeapQueueState {
                heap: Some(BinaryHeap::new()),
                generation: 0,
            }),
            semaphore: Semaphore::new(0),
        }
    }

    /// The current generation, see [`Self::discard_all`].
    pub(super) fn generation(&self) -> u64 {
        self.state.lock().generation
    }

    /// Queues `item` if `generation` is the current generation. If the queue is closed, `item` is
    /// dropped instead. Returns `item` back if the generation doesn't match.
    pub(super) fn push(&self, item: T, generation: u64) -> Result<(), T> {
        let mut state = self.state.lock();
        if state.generation != generation {
            return Err(item);
        }
        let Some(heap) = state.heap.as_mut() else {
            return Ok(());
        };
        heap.push(item);
        // Add the permit while holding the lock, so that `close` can't run in between and leave
        // a permit without an item behind.
        self.semaphore.add_permits(1);
        Ok(())
    }

    /// Queues `item` for the current generation, after passing the generation to `set_generation`.
    /// If the queue is closed, `item` is dropped instead.
    pub(super) fn push_current(&self, mut item: T, set_generation: impl FnOnce(&mut T, u64)) {
        let mut state = self.state.lock();
        set_generation(&mut item, state.generation);
        let Some(heap) = state.heap.as_mut() else {
            return;
        };
        heap.push(item);
        self.semaphore.add_permits(1);
    }

    /// Waits for an item and takes it out of the queue. Fails once the queue is closed.
    pub(super) async fn pop(&self) -> Result<T> {
        let Ok(permit) = self.semaphore.acquire().await else {
            bail!("the idle queue was closed");
        };
        permit.forget();
        let mut state = self.state.lock();
        // Every permit belongs to a queued item, so the heap only lacks the item if it was closed
        // after the permit was acquired.
        let Some(item) = state.heap.as_mut().and_then(|heap| heap.pop()) else {
            bail!("the idle queue was closed");
        };
        Ok(item)
    }

    pub(super) fn reduce_to_one(&self) {
        // Drain the semaphore permits
        let mut n = self.semaphore.forget_permits(usize::MAX);
        if n <= 1 {
            self.semaphore.add_permits(n);
            return;
        }
        let mut state = self.state.lock();
        let Some(heap) = state.heap.as_mut() else {
            return;
        };
        // We must only pop n items even if there are more since we only have n permits
        let top = heap.pop().unwrap();
        n -= 1;
        for _ in 0..n {
            heap.pop();
        }
        heap.push(top);
        self.semaphore.add_permits(1);
    }

    pub(super) fn reduce_to_zero(&self) {
        let mut state = self.state.lock();
        Self::remove_all(&self.semaphore, &mut state);
    }

    /// Increments the generation and removes all items. Returns how many were removed.
    pub(super) fn discard_all(&self) -> usize {
        let mut state = self.state.lock();
        state.generation += 1;
        Self::remove_all(&self.semaphore, &mut state)
    }

    fn remove_all(semaphore: &Semaphore, state: &mut HeapQueueState<T>) -> usize {
        // Drain the semaphore permits
        let n = semaphore.forget_permits(usize::MAX);
        if n == 0 {
            return 0;
        }
        let Some(heap) = state.heap.as_mut() else {
            return 0;
        };
        // We must only pop n items even if there are more since we only have n permits
        for _ in 0..n {
            heap.pop();
        }
        n
    }

    /// Closes the queue: drops every queued item and makes [`Self::push`] drop the items it is
    /// given from now on.
    pub(super) fn close(&self) {
        let items = {
            let mut state = self.state.lock();
            self.semaphore.close();
            state.heap.take()
        };
        // Drop the items outside of the lock.
        drop(items);
    }
}
