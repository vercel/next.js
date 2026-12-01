//! Bookkeeping of the idle workers of worker-thread pools, and the registry of live pools.
//!
//! This has no N-API dependency, so that it can be unit tested without a Node.js environment.
//! Terminating a worker is left to the caller: the functions here only return the ids of the
//! workers that need to be terminated.

use std::{
    hash::{Hash, Hasher},
    ops::Deref,
    sync::Arc,
};

use parking_lot::Mutex;
use rustc_hash::{FxBuildHasher, FxHashSet};
use tokio::sync::oneshot;

use crate::pool_stats::NodeJsPoolStats;

/// The state of one worker-thread pool.
pub(crate) struct PoolState {
    /// The ids of the idle workers. `None` once the pool is closed.
    idle_workers: Mutex<Option<Vec<u32>>>,
    pub(crate) stats: Arc<Mutex<NodeJsPoolStats>>,
    /// Operations waiting for a worker to become idle.
    ///
    /// Lock order: `generation` before `waiters` before `idle_workers`.
    waiters: Mutex<Vec<oneshot::Sender<u32>>>,
    /// Incremented by [`Self::kill_all_workers`]. Workers acquired or spawned for an older
    /// generation are terminated instead of being returned to the idle workers. The lock is held
    /// while comparing the generation and returning a worker, so that a concurrent kill can't miss
    /// it.
    generation: Mutex<u64>,
}

impl Default for PoolState {
    /// Creates an open pool without workers.
    fn default() -> Self {
        Self {
            idle_workers: Mutex::new(Some(Vec::new())),
            stats: Default::default(),
            waiters: Default::default(),
        }
    }
}

impl PoolState {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    /// Takes an idle worker, if there is one.
    pub(crate) fn pop_idle(&self) -> Option<u32> {
        self.idle_workers.lock().as_mut()?.pop()
    }

    /// Takes an idle worker if there is one, or registers `waiter` to receive the next worker
    /// that becomes idle otherwise.
    pub(crate) fn pop_idle_or_wait(&self, waiter: oneshot::Sender<u32>) -> Option<u32> {
        let mut waiters = self.waiters.lock();
        if let Some(worker_id) = self.pop_idle() {
            return Some(worker_id);
        }
        waiters.push(waiter);
        None
    }

    /// The current generation, see [`Self::kill_all_workers`].
    pub(crate) fn generation(&self) -> u64 {
        *self.generation.lock()
    }

    /// Hands a worker that finished an operation to a waiting operation, or makes it idle.
    /// `generation` is the [generation](Self::generation) read when the operation started.
    ///
    /// Returns the worker id back if the pool killed all workers since then, or if the pool is
    /// closed: the caller must terminate the worker.
    #[must_use]
    pub(crate) fn return_worker(&self, worker_id: u32, generation: u64) -> Option<u32> {
        let current_generation = self.generation.lock();
        if *current_generation != generation {
            drop(current_generation);
            self.stats.lock().remove_worker();
            return Some(worker_id);
        }
        // Keep holding the generation lock while returning the worker.
        let mut waiters = self.waiters.lock();
        while let Some(waiter) = waiters.pop() {
            // Fails if the waiting operation was canceled; try the next one then.
            if waiter.send(worker_id).is_ok() {
                return None;
            }
        }
        let mut idle_workers = self.idle_workers.lock();
        if let Some(idle_workers) = idle_workers.as_mut() {
            idle_workers.push(worker_id);
            return None;
        }
        drop(idle_workers);
        drop(waiters);
        drop(current_generation);
        self.stats.lock().remove_worker();
        Some(worker_id)
    }

    /// Increments the generation and removes all idle workers, and returns the removed ones: the
    /// caller must terminate them. Workers that are currently in use are handed back for
    /// termination by [`Self::return_worker`] when their operation finishes.
    #[must_use]
    pub(crate) fn kill_all_workers(&self) -> Vec<u32> {
        let workers = {
            let mut generation = self.generation.lock();
            *generation += 1;
            self.idle_workers
                .lock()
                .as_mut()
                .map(std::mem::take)
                .unwrap_or_default()
        };
        let mut stats = self.stats.lock();
        for _ in &workers {
            stats.remove_worker();
        }
        workers
    }

    /// Removes idle workers so that at most `max_idle` remain, and returns the removed ones: the
    /// caller must terminate them.
    #[must_use]
    pub(crate) fn reduce_to(&self, max_idle: usize) -> Vec<u32> {
        let workers = {
            let mut idle_workers = self.idle_workers.lock();
            match idle_workers.as_mut() {
                Some(idle_workers) if idle_workers.len() > max_idle => {
                    idle_workers.split_off(max_idle)
                }
                _ => return Vec::new(),
            }
        };
        let mut stats = self.stats.lock();
        for _ in &workers {
            stats.remove_worker();
        }
        workers
    }

    /// Closes the pool and returns its idle workers: the caller must terminate them. Workers
    /// returned with [`Self::return_worker`] from now on are handed back for termination too.
    #[must_use]
    fn close(&self) -> Vec<u32> {
        let workers = self.idle_workers.lock().take().unwrap_or_default();
        let mut stats = self.stats.lock();
        for _ in &workers {
            stats.remove_worker();
        }
        workers
    }

    #[cfg(test)]
    fn idle_workers(&self) -> Vec<u32> {
        self.idle_workers.lock().clone().unwrap_or_default()
    }
}

/// Terminates the worker with the given id, which belongs to a pool with the given key.
pub(crate) type TerminateWorker<K> = fn(&K, u32);

/// A live pool in a [`PoolRegistry`]: its key and its state.
///
/// Compared and hashed by the address of the state, which identifies the pool: pools with the same
/// key have separate states.
#[derive(Clone)]
struct RegisteredPool<K> {
    key: K,
    state: Arc<PoolState>,
}

impl<K> PartialEq for RegisteredPool<K> {
    fn eq(&self, other: &Self) -> bool {
        Arc::ptr_eq(&self.state, &other.state)
    }
}

impl<K> Eq for RegisteredPool<K> {}

impl<K> Hash for RegisteredPool<K> {
    fn hash<H: Hasher>(&self, state: &mut H) {
        Arc::as_ptr(&self.state).hash(state);
    }
}

/// The states of all live worker-thread pools, so that they can be scaled down globally.
pub(crate) struct PoolRegistry<K> {
    pools: Mutex<FxHashSet<RegisteredPool<K>>>,
}

impl<K: Clone + Send + Sync + 'static> PoolRegistry<K> {
    pub(crate) const fn new() -> Self {
        Self {
            pools: Mutex::new(FxHashSet::with_hasher(FxBuildHasher)),
        }
    }

    /// Registers a new pool's state until the returned [`PoolRegistration`] is dropped.
    pub(crate) fn register(
        &'static self,
        key: K,
        terminate: TerminateWorker<K>,
    ) -> PoolRegistration<K> {
        let pool = RegisteredPool {
            key,
            state: Arc::new(PoolState::new()),
        };
        self.pools.lock().insert(pool.clone());
        PoolRegistration {
            registry: self,
            pool,
            terminate,
        }
    }

    /// Removes idle workers from every pool so that at most `max_idle` remain in each, and
    /// returns the removed ones: the caller must terminate them.
    #[must_use]
    pub(crate) fn reduce_to(&self, max_idle: usize) -> Vec<(K, u32)> {
        // Release the registry lock before locking the pools' states.
        let pools: Vec<_> = self.pools.lock().iter().cloned().collect();
        pools
            .into_iter()
            .flat_map(|RegisteredPool { key, state }| {
                state
                    .reduce_to(max_idle)
                    .into_iter()
                    .map(move |worker_id| (key.clone(), worker_id))
            })
            .collect()
    }

    #[cfg(test)]
    fn contains(&self, state: &Arc<PoolState>) -> bool {
        self.pools
            .lock()
            .iter()
            .any(|pool| Arc::ptr_eq(&pool.state, state))
    }
}

/// Publishes a pool's state in its [`PoolRegistry`] for as long as the pool is alive.
///
/// The pool is owned by its `EvaluatePool` cell. When the cell is dropped (e.g. replaced after an
/// invalidation, evicted, or dropped when turbo-tasks shuts down), this unregisters the state and
/// closes it: its idle workers are terminated, and so are workers that in-flight operations return
/// later.
///
/// Derefs to the pool's state.
pub(crate) struct PoolRegistration<K: Clone + Send + Sync + 'static> {
    registry: &'static PoolRegistry<K>,
    pool: RegisteredPool<K>,
    terminate: TerminateWorker<K>,
}

impl<K: Clone + Send + Sync + 'static> Deref for PoolRegistration<K> {
    type Target = Arc<PoolState>;

    fn deref(&self) -> &Self::Target {
        &self.pool.state
    }
}

impl<K: Clone + Send + Sync + 'static> Drop for PoolRegistration<K> {
    fn drop(&mut self) {
        self.registry.pools.lock().remove(&self.pool);
        for worker_id in self.pool.state.close() {
            (self.terminate)(&self.pool.key, worker_id);
        }
    }
}

#[cfg(test)]
mod tests {
    use parking_lot::Mutex;

    use super::*;

    /// Each test uses its own registry and key, so that tests running in parallel don't observe
    /// each other's terminations.
    static TERMINATED: Mutex<Vec<(u32, u32)>> = Mutex::new(Vec::new());

    fn record_termination(key: &u32, worker_id: u32) {
        TERMINATED.lock().push((*key, worker_id));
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

    fn leak_registry() -> &'static PoolRegistry<u32> {
        Box::leak(Box::new(PoolRegistry::new()))
    }

    #[test]
    fn default_pool_is_open() {
        let state = PoolState::default();
        assert_eq!(state.return_worker(5), None);
        assert_eq!(state.pop_idle(), Some(5));
    }

    #[test]
    fn drop_unregisters_and_terminates_idle_workers() {
        let registry = leak_registry();
        let registration = registry.register(1, record_termination);
        let state = Arc::clone(&registration);
        assert!(registry.contains(&state));

        assert_eq!(state.return_worker(10, 0), None);
        assert_eq!(state.return_worker(11, 0), None);
        assert_eq!(terminated(1), Vec::<u32>::new());

        drop(registration);
        assert!(!registry.contains(&state));
        assert_eq!(terminated(1), vec![10, 11]);
        assert_eq!(state.idle_workers(), Vec::<u32>::new());
    }

    #[test]
    fn return_after_drop_terminates_worker() {
        let registry = leak_registry();
        let registration = registry.register(2, record_termination);
        let state = Arc::clone(&registration);

        drop(registration);
        // An operation that was still running when the pool was dropped returns its worker.
        assert_eq!(state.return_worker(20, 0), Some(20));
        assert_eq!(state.idle_workers(), Vec::<u32>::new());
        assert_eq!(state.pop_idle(), None);
    }

    #[test]
    fn return_hands_worker_to_waiter() {
        let registry = leak_registry();
        let registration = registry.register(3, record_termination);
        let state: &Arc<PoolState> = &registration;

        let (canceled_tx, canceled_rx) = oneshot::channel();
        let (tx, mut rx) = oneshot::channel();
        assert_eq!(state.pop_idle_or_wait(tx), None);
        assert_eq!(state.pop_idle_or_wait(canceled_tx), None);
        drop(canceled_rx);

        assert_eq!(state.return_worker(30, 0), None);
        assert_eq!(rx.try_recv(), Ok(30));
        assert_eq!(state.idle_workers(), Vec::<u32>::new());
    }

    #[test]
    fn drop_does_not_affect_other_pool() {
        let registry = leak_registry();
        let registration_a = registry.register(4, record_termination);
        let registration_b = registry.register(5, record_termination);
        let state_a = Arc::clone(&registration_a);
        let state_b = Arc::clone(&registration_b);
        assert_eq!(state_a.return_worker(40, 0), None);
        assert_eq!(state_b.return_worker(50, 0), None);

        drop(registration_a);
        assert!(!registry.contains(&state_a));
        assert!(registry.contains(&state_b));
        assert_eq!(terminated(4), vec![40]);
        assert_eq!(terminated(5), Vec::<u32>::new());
        assert_eq!(state_b.pop_idle(), Some(50));
    }

    #[test]
    fn reduce_to_scales_down_registered_pools() {
        let registry = leak_registry();
        let registration_a = registry.register(6, record_termination);
        let registration_b = registry.register(7, record_termination);
        for worker_id in [60, 61, 62] {
            assert_eq!(registration_a.return_worker(worker_id, 0), None);
        }
        assert_eq!(registration_b.return_worker(70, 0), None);

        let mut removed = registry.reduce_to(1);
        removed.sort_unstable();
        assert_eq!(removed, vec![(6, 61), (6, 62)]);
        assert_eq!(registration_a.idle_workers(), vec![60]);
        assert_eq!(registration_b.idle_workers(), vec![70]);

        let mut removed = registry.reduce_to(0);
        removed.sort_unstable();
        assert_eq!(removed, vec![(6, 60), (7, 70)]);
    }

    #[test]
    fn kill_all_workers_retires_idle_and_in_use_workers() {
        let registry = leak_registry();
        let registration = registry.register(8, record_termination);
        let state: &Arc<PoolState> = &registration;
        let old_generation = state.generation();
        assert_eq!(state.return_worker(80, old_generation), None);

        // The idle worker is handed back for termination.
        assert_eq!(state.kill_all_workers(), vec![80]);
        assert_eq!(state.idle_workers(), Vec::<u32>::new());

        // A worker of an operation that started before the kill is handed back for termination.
        assert_eq!(state.return_worker(81, old_generation), Some(81));
        assert_eq!(state.idle_workers(), Vec::<u32>::new());

        // A worker of an operation that started after the kill is kept.
        assert_eq!(state.return_worker(82, state.generation()), None);
        assert_eq!(state.idle_workers(), vec![82]);
    }
}
