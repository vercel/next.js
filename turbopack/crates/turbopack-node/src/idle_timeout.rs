//! Stops Node.js processes and workers that stay idle for too long.

use std::{
    cmp::Ordering,
    collections::BinaryHeap,
    sync::{Arc, Weak},
    time::Duration,
};

use tokio::{
    select,
    sync::Notify,
    time::{Instant, sleep_until},
};

use crate::backend::NodePoolOptions;

/// How far in the future the reaper sleeps when no idle item can expire. It is woken up by
/// [`IdleQueue::idle_changed`] long before then.
const FAR_FUTURE: Duration = Duration::from_secs(60 * 60 * 24 * 365);

/// An idle process or worker, together with the time it became idle.
pub(crate) struct Idle<T> {
    pub(crate) item: T,
    pub(crate) idle_since: Instant,
}

impl<T> Idle<T> {
    /// An item that becomes idle now.
    pub(crate) fn now(item: T) -> Self {
        Self {
            item,
            idle_since: Instant::now(),
        }
    }
}

// Idle items are ordered by the item only, not by the time they became idle.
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

/// The result of [`IdleQueue::expire_idle`].
pub(crate) struct ExpiredIdle<T> {
    /// The removed items. The caller must stop them.
    pub(crate) expired: Vec<T>,
    /// When the next of the kept items expires, if any can expire without anything else becoming
    /// idle first.
    pub(crate) next_expiry: Option<Instant>,
}

/// The idle processes or workers of a pool.
pub(crate) trait IdleQueue: Send + Sync + 'static {
    type Item: Send + 'static;

    /// Removes every idle item that has been idle for longer than `options.idle_timeout`, except
    /// for the `options.min_idle` ones that the pool keeps.
    ///
    /// Returns `None` once the pool is closed: nothing will become idle anymore.
    fn expire_idle(
        &self,
        options: &NodePoolOptions,
        now: Instant,
    ) -> Option<ExpiredIdle<Self::Item>>;

    /// Notified (with [`Notify::notify_waiters`]) whenever something becomes idle, and when the
    /// pool is closed or dropped.
    fn idle_changed(&self) -> &Arc<Notify>;
}

/// Starts a task that calls [`IdleQueue::expire_idle`] whenever an idle item of `queue` may have
/// expired, and passes the expired items to `on_expired`, which must stop them.
///
/// The task only holds a [`Weak`] reference to `queue` while it waits, so it doesn't keep the pool
/// alive. It ends once the pool is closed or dropped.
pub(crate) fn spawn_idle_reaper<Q: IdleQueue>(
    queue: &Arc<Q>,
    options: NodePoolOptions,
    on_expired: impl Fn(Vec<Q::Item>) + Send + 'static,
) {
    let notify = queue.idle_changed().clone();
    let queue = Arc::downgrade(queue);
    tokio::spawn(idle_reaper(queue, notify, options, on_expired));
}

async fn idle_reaper<Q: IdleQueue>(
    queue: Weak<Q>,
    notify: Arc<Notify>,
    options: NodePoolOptions,
    on_expired: impl Fn(Vec<Q::Item>),
) {
    loop {
        // Register for notifications before checking the queue, so that nothing that becomes
        // idle in between is missed.
        let notified = notify.notified();
        let now = Instant::now();
        let Some(ExpiredIdle {
            expired,
            next_expiry,
        }) = queue
            .upgrade()
            .and_then(|queue| queue.expire_idle(&options, now))
        else {
            return;
        };
        if !expired.is_empty() {
            on_expired(expired);
        }
        select! {
            _ = sleep_until(next_expiry.unwrap_or(now + FAR_FUTURE)) => {}
            _ = notified => {}
        }
    }
}

/// Removes the items of `items[..expirable]` that have been idle for longer than `idle_timeout`,
/// in place: the other items keep their order.
///
/// Panics if `expirable` is greater than `items.len()`.
pub(crate) fn extract_expired<T>(
    items: &mut Vec<Idle<T>>,
    expirable: usize,
    idle_timeout: Duration,
    now: Instant,
) -> ExpiredIdle<T> {
    let expired: Vec<T> = items
        .extract_if(..expirable, |idle| idle.idle_since + idle_timeout <= now)
        .map(|idle| idle.item)
        .collect();
    let next_expiry = items[..expirable - expired.len()]
        .iter()
        .map(|idle| idle.idle_since + idle_timeout)
        .min();
    ExpiredIdle {
        expired,
        next_expiry,
    }
}

/// Removes every item of `heap` that has been idle for longer than `options.idle_timeout`, except
/// for the `options.min_idle` greatest items, which are kept regardless of how long they have been
/// idle: those are the ones handed out first.
pub(crate) fn expire_heap<T: Ord>(
    heap: &mut BinaryHeap<Idle<T>>,
    options: &NodePoolOptions,
    now: Instant,
) -> ExpiredIdle<T> {
    let kept: Vec<_> = (0..options.min_idle).map_while(|_| heap.pop()).collect();
    // Neither conversion allocates: the heap is a `Vec` in heap order.
    let mut items = std::mem::take(heap).into_vec();
    let expirable = items.len();
    let expired = extract_expired(&mut items, expirable, options.idle_timeout, now);
    *heap = BinaryHeap::from(items);
    heap.extend(kept);
    expired
}

#[cfg(test)]
mod tests {
    use super::*;

    const TIMEOUT: Duration = Duration::from_secs(1);

    fn idle<T>(items: impl IntoIterator<Item = (T, Instant)>) -> Vec<Idle<T>> {
        items
            .into_iter()
            .map(|(item, idle_since)| Idle { item, idle_since })
            .collect()
    }

    fn items<T: Copy>(idle: &[Idle<T>]) -> Vec<T> {
        idle.iter().map(|idle| idle.item).collect()
    }

    #[test]
    fn expires_only_expirable_items_and_keeps_order() {
        let start = Instant::now();
        let recent = start + Duration::from_millis(1000);
        let now = start + Duration::from_millis(1500);
        let mut queue = idle([("a", start), ("b", recent), ("c", start), ("d", start)]);

        // "d" has expired too, but isn't expirable.
        let ExpiredIdle {
            expired,
            next_expiry,
        } = extract_expired(&mut queue, 3, TIMEOUT, now);
        assert_eq!(expired, vec!["a", "c"]);
        assert_eq!(items(&queue), vec!["b", "d"]);
        assert_eq!(next_expiry, Some(recent + TIMEOUT));
    }

    #[test]
    fn nothing_expirable() {
        let start = Instant::now();
        let mut queue = idle([("a", start), ("b", start)]);
        let ExpiredIdle {
            expired,
            next_expiry,
        } = extract_expired(&mut queue, 0, TIMEOUT, start + Duration::from_secs(10));
        assert!(expired.is_empty());
        assert_eq!(items(&queue), vec!["a", "b"]);
        assert_eq!(next_expiry, None);
    }

    #[test]
    fn everything_expires() {
        let start = Instant::now();
        let mut queue = idle([("a", start), ("b", start)]);
        let ExpiredIdle {
            expired,
            next_expiry,
        } = extract_expired(&mut queue, 2, TIMEOUT, start + TIMEOUT);
        assert_eq!(expired, vec!["a", "b"]);
        assert!(queue.is_empty());
        assert_eq!(next_expiry, None);
    }
}
