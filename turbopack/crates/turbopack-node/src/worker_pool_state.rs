//! Bookkeeping of the idle workers of a worker-thread pool.
//!
//! This has no N-API dependency, so that it can be unit tested without a Node.js environment.
//! Terminating a worker is left to the caller: the functions here only return the ids of the
//! workers that need to be terminated.
//!
//! A worker thread can also exit on its own. Such a dead worker is discarded the next time the
//! pool touches it: when it's returned after an operation, popped as an idle worker, or when the
//! idle reaper runs. It's removed from the stats exactly once, like a worker that is terminated.

use std::{ops::Deref, sync::Arc, time::Duration};

use parking_lot::Mutex;
use tokio::{
    sync::{Notify, oneshot},
    time::Instant,
};

use crate::{
    backend::NodePoolOptions,
    idle_heap_queue::IdleHeapQueue,
    idle_timeout::{ExpiredIdle, IdleQueue, spawn_idle_reaper},
    ids::WorkerId,
    pool_stats::NodeJsPoolStats,
};

/// A worker of a worker-thread pool, together with the time it has spent in operations so far.
///
/// Ordered by that time first, like the child-process pool orders its processes: the pool hands
/// out, and keeps when it scales down, the most warmed-up worker.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub(crate) struct PoolWorker {
    pub(crate) invested: Duration,
    pub(crate) id: WorkerId,
}

impl PoolWorker {
    /// A worker that has just booted.
    pub(crate) fn fresh(id: WorkerId) -> Self {
        Self {
            invested: Duration::ZERO,
            id,
        }
    }
}

/// Whether a worker is still alive, i.e. didn't exit on its own and wasn't terminated.
pub(crate) type IsAlive = fn(WorkerId) -> bool;

/// The state of one worker-thread pool.
pub(crate) struct PoolState {
    /// The idle workers, handing out the one that has spent the most time in operations first.
    idle_workers: IdleHeapQueue<PoolWorker>,
    pub(crate) stats: Arc<Mutex<NodeJsPoolStats>>,
    /// Lock order: `waiters` before `idle_workers`.
    waiters: Mutex<Waiters>,
    is_alive: IsAlive,
}

#[derive(Default)]
struct Waiters {
    /// Operations waiting for a worker to become idle.
    senders: Vec<oneshot::Sender<PoolWorker>>,
    /// Set once the pool is closed: returned workers are terminated instead of becoming idle.
    closed: bool,
}

impl Default for PoolState {
    /// Creates an open pool without workers, whose workers never exit on their own.
    fn default() -> Self {
        Self::new(|_| true)
    }
}

impl PoolState {
    pub(crate) fn new(is_alive: IsAlive) -> Self {
        Self {
            idle_workers: IdleHeapQueue::new(),
            stats: Default::default(),
            waiters: Default::default(),
            is_alive,
        }
    }

    /// Takes the idle worker that has spent the most time in operations, if there is one. Dead
    /// idle workers are discarded on the way.
    pub(crate) fn pop_idle(&self) -> Option<PoolWorker> {
        loop {
            let worker = self.idle_workers.try_pop()?;
            if (self.is_alive)(worker.id) {
                return Some(worker);
            }
            self.stats.lock().remove_worker();
        }
    }

    /// Takes an idle worker if there is one, or registers `waiter` to receive the next worker
    /// that becomes idle otherwise.
    fn pop_idle_or_wait(&self, waiter: oneshot::Sender<PoolWorker>) -> Option<PoolWorker> {
        let mut waiters = self.waiters.lock();
        if let Some(worker) = self.pop_idle() {
            return Some(worker);
        }
        waiters.senders.push(waiter);
        None
    }

    /// Hands a worker that finished an operation to a waiting operation, or makes it idle.
    ///
    /// A worker sent to a waiter counts as handed over: if the waiter is dropped without receiving
    /// it, [`IdleWaiter`] returns it again.
    ///
    /// Returns the worker id back if the pool is closed: the caller must terminate the worker. A
    /// dead worker is discarded instead.
    #[must_use]
    pub(crate) fn return_worker(&self, mut worker: PoolWorker) -> Option<WorkerId> {
        if !(self.is_alive)(worker.id) {
            self.stats.lock().remove_worker();
            return None;
        }
        let mut waiters = self.waiters.lock();
        while let Some(waiter) = waiters.senders.pop() {
            // Fails if the waiting operation was canceled; try the next one then.
            match waiter.send(worker) {
                Ok(()) => return None,
                Err(returned) => worker = returned,
            }
        }
        if !waiters.closed {
            self.idle_workers.push(worker);
            return None;
        }
        drop(waiters);
        self.stats.lock().remove_worker();
        Some(worker.id)
    }

    /// Closes the pool and returns its idle workers: the caller must terminate them. Workers
    /// returned with [`Self::return_worker`] from now on are handed back for termination too.
    #[must_use]
    fn close(&self) -> Vec<WorkerId> {
        let workers = {
            let mut waiters = self.waiters.lock();
            waiters.closed = true;
            self.idle_workers.drain()
        };
        self.idle_workers.pushed_or_closed().notify_waiters();
        self.stats.lock().remove_workers(workers.len());
        workers.into_iter().map(|worker| worker.id).collect()
    }

    /// The ids of the idle workers, sorted.
    #[cfg(test)]
    fn idle_workers(&self) -> Vec<u32> {
        let mut ids: Vec<u32> = self
            .idle_workers
            .items()
            .into_iter()
            .map(|worker| worker.id.0)
            .collect();
        ids.sort_unstable();
        ids
    }
}

impl IdleQueue for PoolState {
    type Item = WorkerId;

    /// Keeps the `min_idle` workers that have spent the most time in operations, which
    /// [`PoolState::pop_idle`] hands out first. Dead idle workers are discarded first, so that they
    /// don't count towards `min_idle`.
    fn expire_idle(
        &self,
        options: &NodePoolOptions,
        now: Instant,
    ) -> Option<ExpiredIdle<WorkerId>> {
        // Holding `waiters` makes the check atomic with respect to `close`.
        let waiters = self.waiters.lock();
        if waiters.closed {
            return None;
        }
        let dead = self
            .idle_workers
            .remove_where(|worker| !(self.is_alive)(worker.id));
        let expired = self.idle_workers.expire_idle(options, now);
        drop(waiters);
        self.stats.lock().remove_workers(dead);
        let ExpiredIdle {
            expired,
            next_expiry,
        } = expired?;
        self.stats.lock().remove_workers(expired.len());
        Some(ExpiredIdle {
            expired: expired.into_iter().map(|worker| worker.id).collect(),
            next_expiry,
        })
    }

    fn pushed_or_closed(&self) -> &Arc<Notify> {
        self.idle_workers.pushed_or_closed()
    }
}

/// Terminates the worker with the given id, which belongs to a pool with the given key.
pub(crate) type TerminateWorker<K> = fn(&K, WorkerId);

/// Owns a pool's state, and closes it when the pool is dropped. Derefs to the state.
///
/// The pool is owned by its `EvaluatePool` cell. When the cell is dropped (e.g. replaced after an
/// invalidation, evicted, or dropped when turbo-tasks shuts down), this closes the state: its idle
/// workers are terminated, and so are workers that in-flight operations return later.
pub(crate) struct PoolStateOwner<K: Send + Sync + 'static> {
    key: K,
    state: Arc<PoolState>,
    terminate: TerminateWorker<K>,
}

impl<K: Clone + Send + Sync + 'static> PoolStateOwner<K> {
    /// Creates a new pool state, and starts the task that terminates its expired idle workers.
    /// Must be called within a Tokio runtime.
    pub(crate) fn new(
        key: K,
        terminate: TerminateWorker<K>,
        is_alive: IsAlive,
        options: NodePoolOptions,
    ) -> Self {
        let state = Arc::new(PoolState::new(is_alive));
        spawn_idle_reaper(&state, options, {
            let key = key.clone();
            move |expired: Vec<WorkerId>| {
                for worker_id in expired {
                    terminate(&key, worker_id);
                }
            }
        });
        Self {
            key,
            state,
            terminate,
        }
    }

    /// Takes an idle worker if there is one, or registers to receive the next worker that becomes
    /// idle otherwise.
    pub(crate) fn pop_idle_or_waiter(&self) -> Result<PoolWorker, IdleWaiter<K>> {
        let (tx, rx) = oneshot::channel();
        match self.state.pop_idle_or_wait(tx) {
            Some(worker) => Ok(worker),
            None => Err(IdleWaiter {
                rx,
                state: self.state.clone(),
                key: self.key.clone(),
                terminate: self.terminate,
            }),
        }
    }
}

/// An operation's wait for the next worker that becomes idle.
///
/// If this is dropped without receiving the worker that was sent to it, e.g. because the operation
/// booted a worker instead or was canceled, it returns that worker to the pool, so that the worker
/// isn't lost.
pub(crate) struct IdleWaiter<K> {
    rx: oneshot::Receiver<PoolWorker>,
    state: Arc<PoolState>,
    key: K,
    terminate: TerminateWorker<K>,
}

impl<K> IdleWaiter<K> {
    /// Waits for the worker. Fails if the pool's state is dropped without sending one.
    pub(crate) async fn recv(mut self) -> Result<PoolWorker, oneshot::error::RecvError> {
        (&mut self.rx).await
    }
}

impl<K> Drop for IdleWaiter<K> {
    fn drop(&mut self) {
        // Closing first makes later sends fail, so that `return_worker` tries the next waiter.
        self.rx.close();
        if let Ok(worker) = self.rx.try_recv()
            && let Some(worker_id) = self.state.return_worker(worker)
        {
            (self.terminate)(&self.key, worker_id);
        }
    }
}

impl<K: Send + Sync + 'static> Deref for PoolStateOwner<K> {
    type Target = Arc<PoolState>;

    fn deref(&self) -> &Self::Target {
        &self.state
    }
}

impl<K: Send + Sync + 'static> Drop for PoolStateOwner<K> {
    fn drop(&mut self) {
        for worker_id in self.state.close() {
            (self.terminate)(&self.key, worker_id);
        }
    }
}

#[cfg(test)]
mod tests {
    use std::time::Duration;

    use parking_lot::Mutex;

    use super::*;
    use crate::worker_permits::{IdleWorker, WorkerPermits};

    /// Each test uses its own key, so that tests running in parallel don't observe each other's
    /// terminations.
    static TERMINATED: Mutex<Vec<(u32, u32)>> = Mutex::new(Vec::new());

    fn record_termination(key: &u32, worker_id: WorkerId) {
        TERMINATED.lock().push((*key, worker_id.0));
    }

    fn terminated(key: u32) -> Vec<u32> {
        let mut workers: Vec<u32> = TERMINATED
            .lock()
            .iter()
            .filter(|(k, _)| *k == key)
            .map(|(_, worker_id)| *worker_id)
            .collect();
        workers.sort_unstable();
        workers
    }

    /// A worker that has spent `invested_ms` in operations.
    fn worker(id: u32, invested_ms: u64) -> PoolWorker {
        PoolWorker {
            invested: Duration::from_millis(invested_ms),
            id: WorkerId(id),
        }
    }

    /// A worker that has just booted.
    fn fresh(id: u32) -> PoolWorker {
        PoolWorker::fresh(WorkerId(id))
    }

    fn ids<const N: usize>(ids: [u32; N]) -> Vec<WorkerId> {
        ids.into_iter().map(WorkerId).collect()
    }

    /// Every worker is alive.
    const ALIVE: IsAlive = |_| true;

    /// The workers that exited on their own. Each test uses its own worker ids.
    static DEAD: Mutex<Vec<u32>> = Mutex::new(Vec::new());

    fn exit(id: u32) {
        DEAD.lock().push(id);
    }

    fn alive_unless_exited(id: WorkerId) -> bool {
        !DEAD.lock().contains(&id.0)
    }

    fn workers_in_stats(state: &PoolState) -> u32 {
        state.stats.lock().snapshot().workers
    }

    /// Never expires anything within a test.
    const NO_TIMEOUT: NodePoolOptions = NodePoolOptions {
        idle_timeout: Duration::from_secs(3600),
        min_idle: 0,
    };

    async fn wait_for_terminated(key: u32, expected: Vec<u32>) {
        let deadline = Instant::now() + Duration::from_secs(10);
        while terminated(key) != expected {
            assert!(
                Instant::now() < deadline,
                "terminated {:?}, expected {expected:?}",
                terminated(key)
            );
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
    }

    #[test]
    fn default_pool_is_open() {
        let state = PoolState::default();
        assert_eq!(state.return_worker(fresh(5)), None);
        assert_eq!(state.pop_idle(), Some(fresh(5)));
    }

    #[tokio::test]
    async fn drop_terminates_idle_workers() {
        let owner = PoolStateOwner::new(1, record_termination, ALIVE, NO_TIMEOUT);
        let state = Arc::clone(&owner);

        assert_eq!(state.return_worker(fresh(10)), None);
        assert_eq!(state.return_worker(fresh(11)), None);
        assert_eq!(terminated(1), Vec::<u32>::new());

        drop(owner);
        assert_eq!(terminated(1), vec![10, 11]);
        assert_eq!(state.idle_workers(), Vec::<u32>::new());
    }

    #[tokio::test]
    async fn return_after_drop_terminates_worker() {
        let owner = PoolStateOwner::new(2, record_termination, ALIVE, NO_TIMEOUT);
        let state = Arc::clone(&owner);

        drop(owner);
        // An operation that was still running when the pool was dropped returns its worker.
        assert_eq!(state.return_worker(fresh(20)), Some(WorkerId(20)));
        assert_eq!(state.idle_workers(), Vec::<u32>::new());
        assert_eq!(state.pop_idle(), None);
    }

    #[tokio::test]
    async fn return_hands_worker_to_waiter() {
        let owner = PoolStateOwner::new(3, record_termination, ALIVE, NO_TIMEOUT);
        let state: &Arc<PoolState> = &owner;

        let (canceled_tx, canceled_rx) = oneshot::channel();
        let (tx, mut rx) = oneshot::channel();
        assert_eq!(state.pop_idle_or_wait(tx), None);
        assert_eq!(state.pop_idle_or_wait(canceled_tx), None);
        drop(canceled_rx);

        // The canceled waiter hands the worker back, and its invested time is kept.
        assert_eq!(state.return_worker(worker(30, 70)), None);
        assert_eq!(rx.try_recv(), Ok(worker(30, 70)));
        assert_eq!(state.idle_workers(), Vec::<u32>::new());
    }

    #[test]
    fn invested_time_survives_reuse() {
        let state = PoolState::default();
        assert_eq!(state.return_worker(worker(1, 40)), None);
        assert_eq!(state.return_worker(worker(2, 30)), None);
        // Both workers are reused; worker 2 comes back with more total time than worker 1.
        let mut reused = state.pop_idle().unwrap();
        assert_eq!(reused, worker(1, 40));
        let mut second = state.pop_idle().unwrap();
        second.invested += Duration::from_millis(20);
        reused.invested += Duration::from_millis(5);
        assert_eq!(state.return_worker(second), None);
        assert_eq!(state.return_worker(reused), None);
        assert_eq!(state.pop_idle(), Some(worker(2, 50)));
        assert_eq!(state.pop_idle(), Some(worker(1, 45)));
    }

    #[tokio::test]
    async fn drop_does_not_affect_other_pool() {
        let owner_a = PoolStateOwner::new(4, record_termination, ALIVE, NO_TIMEOUT);
        let owner_b = PoolStateOwner::new(5, record_termination, ALIVE, NO_TIMEOUT);
        assert_eq!(owner_a.return_worker(fresh(40)), None);
        assert_eq!(owner_b.return_worker(fresh(50)), None);

        drop(owner_a);
        assert_eq!(terminated(4), vec![40]);
        assert_eq!(terminated(5), Vec::<u32>::new());
        assert_eq!(owner_b.pop_idle(), Some(fresh(50)));
    }

    #[test]
    fn pop_hands_out_the_most_invested_worker_first() {
        let state = PoolState::default();
        for worker in [worker(1, 10), worker(2, 30), worker(3, 20)] {
            assert_eq!(state.return_worker(worker), None);
        }
        assert_eq!(state.pop_idle(), Some(worker(2, 30)));
        assert_eq!(state.pop_idle(), Some(worker(3, 20)));
        assert_eq!(state.pop_idle(), Some(worker(1, 10)));
        assert_eq!(state.pop_idle(), None);
    }

    #[test]
    fn expire_keeps_min_idle_most_invested() {
        let state = PoolState::default();
        let options = NodePoolOptions {
            idle_timeout: Duration::from_secs(1),
            min_idle: 1,
        };
        // Worker 3 is the most recently used one, but it has just booted: worker 1 is the most
        // warmed up.
        for worker in [worker(1, 500), worker(2, 100), worker(3, 0)] {
            assert_eq!(state.return_worker(worker), None);
        }
        let now = Instant::now();

        let ExpiredIdle {
            expired,
            next_expiry,
        } = state.expire_idle(&options, now).unwrap();
        assert_eq!(expired, ids([]));
        assert!(next_expiry.is_some());

        let ExpiredIdle {
            mut expired,
            next_expiry,
        } = state
            .expire_idle(&options, now + Duration::from_secs(2))
            .unwrap();
        expired.sort_unstable();
        assert_eq!(expired, ids([2, 3]));
        assert_eq!(next_expiry, None);
        assert_eq!(state.pop_idle(), Some(worker(1, 500)));
    }

    #[test]
    fn expire_after_close() {
        let state = PoolState::default();
        assert_eq!(state.return_worker(fresh(1)), None);
        assert_eq!(state.close(), ids([1]));
        assert!(state.expire_idle(&NO_TIMEOUT, Instant::now()).is_none());
    }

    #[test]
    fn expire_with_min_idle_zero_removes_every_expired_worker() {
        let state = PoolState::default();
        let options = NodePoolOptions {
            idle_timeout: Duration::from_secs(1),
            min_idle: 0,
        };
        assert_eq!(state.return_worker(fresh(1)), None);
        assert_eq!(state.return_worker(fresh(2)), None);

        let ExpiredIdle {
            mut expired,
            next_expiry,
        } = state
            .expire_idle(&options, Instant::now() + Duration::from_secs(2))
            .unwrap();
        expired.sort_unstable();
        assert_eq!(expired, ids([1, 2]));
        assert_eq!(next_expiry, None);
        assert_eq!(state.idle_workers(), Vec::<u32>::new());
    }

    #[test]
    fn reuse_restarts_worker_idle_time() {
        let state = PoolState::default();
        let options = NodePoolOptions {
            idle_timeout: Duration::from_millis(100),
            min_idle: 0,
        };
        assert_eq!(state.return_worker(fresh(1)), None);
        let first_idle = Instant::now();
        std::thread::sleep(Duration::from_millis(60));
        assert_eq!(state.pop_idle(), Some(fresh(1)));
        assert_eq!(state.return_worker(fresh(1)), None);

        let ExpiredIdle {
            expired,
            next_expiry,
        } = state
            .expire_idle(&options, first_idle + Duration::from_millis(110))
            .unwrap();
        assert_eq!(expired, ids([]));
        assert!(next_expiry.unwrap() > first_idle + options.idle_timeout);
        assert_eq!(state.idle_workers(), vec![1]);
    }

    #[tokio::test]
    async fn idle_workers_expire() {
        let options = NodePoolOptions {
            idle_timeout: Duration::from_millis(100),
            min_idle: 1,
        };
        let owner = PoolStateOwner::new(6, record_termination, ALIVE, options);
        let state: &Arc<PoolState> = &owner;
        assert_eq!(state.return_worker(worker(60, 50)), None);
        assert_eq!(state.return_worker(worker(61, 10)), None);

        // The less warmed-up worker expires, and `min_idle` keeps the other one.
        wait_for_terminated(6, vec![61]).await;
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(terminated(6), vec![61]);
        assert_eq!(state.idle_workers(), vec![60]);

        // A worker that is taken out of the pool doesn't expire while it is in use.
        assert_eq!(state.pop_idle(), Some(worker(60, 50)));
        tokio::time::sleep(Duration::from_millis(300)).await;
        assert_eq!(terminated(6), vec![61]);
    }

    #[tokio::test]
    async fn reaper_does_not_keep_pool_alive() {
        let options = NodePoolOptions {
            idle_timeout: Duration::from_millis(50),
            min_idle: 0,
        };
        let owner = PoolStateOwner::new(7, record_termination, ALIVE, options);
        let weak = Arc::downgrade(&owner);
        assert_eq!(owner.return_worker(fresh(70)), None);
        drop(owner);
        assert_eq!(terminated(7), vec![70]);
        assert_eq!(weak.strong_count(), 0);
        // The reaper ends without terminating anything else.
        tokio::time::sleep(Duration::from_millis(200)).await;
        assert_eq!(terminated(7), vec![70]);
    }

    /// Records a booted worker in the stats of `state`.
    fn add_worker_to_stats(state: &PoolState) {
        let mut stats = state.stats.lock();
        stats.add_booting_worker();
        stats.finished_booting_worker();
    }

    #[tokio::test]
    async fn dropped_waiter_returns_a_sent_worker() {
        let owner = PoolStateOwner::new(8, record_termination, ALIVE, NO_TIMEOUT);
        let waiter = owner.pop_idle_or_waiter().unwrap_err();
        // Sent to the waiter, which is dropped without receiving it.
        assert_eq!(owner.return_worker(worker(80, 25)), None);
        assert_eq!(owner.idle_workers(), Vec::<u32>::new());
        drop(waiter);
        assert_eq!(owner.pop_idle(), Some(worker(80, 25)));
        assert_eq!(terminated(8), Vec::<u32>::new());
    }

    #[tokio::test]
    async fn dropped_waiter_hands_a_sent_worker_to_the_next_waiter() {
        let owner = PoolStateOwner::new(9, record_termination, ALIVE, NO_TIMEOUT);
        let next = owner.pop_idle_or_waiter().unwrap_err();
        let dropped = owner.pop_idle_or_waiter().unwrap_err();
        // The latest waiter gets the worker first.
        assert_eq!(owner.return_worker(worker(90, 5)), None);
        drop(dropped);
        let received = tokio::time::timeout(Duration::from_secs(5), next.recv()).await;
        assert_eq!(
            received,
            Ok(Ok(worker(90, 5))),
            "the next waiter got no worker"
        );
        assert_eq!(owner.idle_workers(), Vec::<u32>::new());
    }

    #[tokio::test]
    async fn dropped_waiter_terminates_a_sent_worker_after_close() {
        let owner = PoolStateOwner::new(10, record_termination, ALIVE, NO_TIMEOUT);
        let state = Arc::clone(&owner);
        add_worker_to_stats(&state);
        let waiter = owner.pop_idle_or_waiter().unwrap_err();
        assert_eq!(owner.return_worker(fresh(100)), None);
        // The pool is dropped while the worker waits in the waiter.
        drop(owner);
        assert_eq!(state.stats.lock().snapshot().workers, 1);
        drop(waiter);
        assert_eq!(terminated(10), vec![100]);
        assert_eq!(state.stats.lock().snapshot().workers, 0);
        assert_eq!(state.idle_workers(), Vec::<u32>::new());
    }

    #[tokio::test]
    async fn received_worker_is_not_returned_again() {
        let owner = PoolStateOwner::new(11, record_termination, ALIVE, NO_TIMEOUT);
        let waiter = owner.pop_idle_or_waiter().unwrap_err();
        assert_eq!(owner.return_worker(fresh(110)), None);
        assert_eq!(waiter.recv().await, Ok(fresh(110)));
        assert_eq!(owner.idle_workers(), Vec::<u32>::new());
        // An idle worker is handed out right away.
        assert_eq!(owner.return_worker(fresh(111)), None);
        assert_eq!(owner.pop_idle_or_waiter().ok(), Some(fresh(111)));
    }

    #[tokio::test]
    async fn dropped_acquire_returns_a_sent_worker() {
        let owner = PoolStateOwner::new(12, record_termination, ALIVE, NO_TIMEOUT);
        let worker_permits = WorkerPermits::new(owner.stats.clone(), 2);
        // Blocks booting, so that the acquire can only wait for an idle worker.
        let blocker = worker_permits.clone();
        tokio::spawn(async move {
            blocker
                .boot_ahead(std::future::pending::<anyhow::Result<PoolWorker>>())
                .await
        });
        while worker_permits.available_bootup_permits() > 0 {
            tokio::task::yield_now().await;
        }

        let mut acquire = Box::pin(worker_permits.acquire(
            || match owner.pop_idle_or_waiter() {
                Ok(worker) => IdleWorker::Ready(worker),
                Err(waiter) => IdleWorker::Wait(async { Ok(waiter.recv().await?) }),
            },
            std::future::pending::<anyhow::Result<PoolWorker>>,
        ));
        assert!(futures::poll!(&mut acquire).is_pending());
        // Sent to the waiting acquire, which is dropped before it's polled again.
        assert_eq!(owner.return_worker(worker(120, 15)), None);
        assert_eq!(owner.idle_workers(), Vec::<u32>::new());
        drop(acquire);
        assert_eq!(owner.pop_idle(), Some(worker(120, 15)));
        assert_eq!(owner.stats.lock().snapshot().queued_tasks, 0);
    }

    #[test]
    fn pop_discards_a_worker_that_exited_while_idle() {
        let state = PoolState::new(alive_unless_exited);
        add_worker_to_stats(&state);
        add_worker_to_stats(&state);
        // The more warmed-up worker would be handed out first.
        assert_eq!(state.return_worker(worker(130, 50)), None);
        assert_eq!(state.return_worker(worker(131, 10)), None);
        exit(130);

        assert_eq!(state.pop_idle(), Some(worker(131, 10)));
        assert_eq!(workers_in_stats(&state), 1);
        assert_eq!(state.pop_idle(), None);
        assert_eq!(workers_in_stats(&state), 1);
    }

    #[tokio::test]
    async fn acquire_waits_for_a_worker_when_every_idle_one_exited() {
        let owner = PoolStateOwner::new(13, record_termination, alive_unless_exited, NO_TIMEOUT);
        add_worker_to_stats(&owner);
        add_worker_to_stats(&owner);
        assert_eq!(owner.return_worker(fresh(132)), None);
        exit(132);

        // No live idle worker: the acquire waits for one, or boots one.
        let waiter = owner.pop_idle_or_waiter().unwrap_err();
        assert_eq!(workers_in_stats(&owner), 1);
        assert_eq!(owner.return_worker(fresh(133)), None);
        assert_eq!(waiter.recv().await, Ok(fresh(133)));
        // A dead worker is discarded, not terminated: its thread is gone already.
        assert_eq!(terminated(13), Vec::<u32>::new());
    }

    #[test]
    fn a_returned_worker_that_exited_is_discarded() {
        let state = PoolState::new(alive_unless_exited);
        add_worker_to_stats(&state);
        add_worker_to_stats(&state);
        // A waiting operation doesn't get the dead worker either.
        let (tx, mut rx) = oneshot::channel();
        assert_eq!(state.pop_idle_or_wait(tx), None);

        exit(134);
        assert_eq!(state.return_worker(worker(134, 20)), None);
        assert_eq!(workers_in_stats(&state), 1);
        assert!(rx.try_recv().is_err());
        assert_eq!(state.idle_workers(), Vec::<u32>::new());
    }

    #[tokio::test]
    async fn a_worker_that_exited_while_idle_is_removed_from_the_stats_once() {
        let options = NodePoolOptions {
            idle_timeout: Duration::from_secs(1),
            min_idle: 0,
        };
        let state = PoolState::new(alive_unless_exited);
        add_worker_to_stats(&state);
        add_worker_to_stats(&state);
        assert_eq!(state.return_worker(fresh(135)), None);
        exit(135);
        // Discarded by the idle reaper before anything popped it: removed from the stats here, and
        // only here. It isn't terminated: its thread is gone already.
        let ExpiredIdle { expired, .. } = state
            .expire_idle(&options, Instant::now() + Duration::from_secs(2))
            .unwrap();
        assert_eq!(expired, ids([]));
        assert_eq!(workers_in_stats(&state), 1);
        assert_eq!(state.pop_idle(), None);
        assert_eq!(workers_in_stats(&state), 1);

        // Same when the pool is closed first.
        let owner = PoolStateOwner::new(14, record_termination, alive_unless_exited, NO_TIMEOUT);
        let closed = Arc::clone(&owner);
        add_worker_to_stats(&closed);
        add_worker_to_stats(&closed);
        assert_eq!(closed.return_worker(fresh(136)), None);
        exit(136);
        drop(owner);
        assert_eq!(workers_in_stats(&closed), 1);
        assert_eq!(closed.pop_idle(), None);
        assert_eq!(workers_in_stats(&closed), 1);
    }

    #[test]
    fn a_worker_that_exited_while_idle_does_not_count_towards_min_idle() {
        let options = NodePoolOptions {
            idle_timeout: Duration::from_secs(1),
            min_idle: 1,
        };
        let state = PoolState::new(alive_unless_exited);
        for _ in 0..3 {
            add_worker_to_stats(&state);
        }
        // The dead worker is the most warmed up, so it would be the one kept for `min_idle`.
        assert_eq!(state.return_worker(worker(137, 500)), None);
        assert_eq!(state.return_worker(worker(138, 100)), None);
        assert_eq!(state.return_worker(worker(139, 0)), None);
        exit(137);

        let ExpiredIdle { expired, .. } = state
            .expire_idle(&options, Instant::now() + Duration::from_secs(2))
            .unwrap();
        // A live worker is kept instead, and the dead one isn't terminated.
        assert_eq!(expired, ids([139]));
        assert_eq!(state.idle_workers(), vec![138]);
        assert_eq!(workers_in_stats(&state), 1);
    }
}
