//! Acquiring a worker for an operation, shared by the child-process and the worker-thread pools.
//!
//! This also records the pool's [`NodeJsPoolStats`]: queued tasks, boot times and operation
//! times, which [`NodeJsPoolStats::wait_time_before_bootup`] bases its estimates on.

use std::{sync::Arc, time::Duration};

use anyhow::{Context, Result};
use parking_lot::Mutex;
use tokio::{
    select,
    sync::{OwnedSemaphorePermit, Semaphore, oneshot},
    time::{Instant, sleep},
};

use crate::pool_stats::NodeJsPoolStats;

/// What [`WorkerPermits::acquire`] gets from the pool's idle workers.
pub(crate) enum IdleWorker<T, W> {
    /// An idle worker that can be used right away.
    #[cfg_attr(not(feature = "worker_pool"), allow(dead_code))]
    Ready(T),
    /// No worker is idle right now: this future resolves to the next worker that becomes idle.
    Wait(W),
}

struct ConcurrencyState {
    available: usize,
    /// Operations resuming after an external request (they already hold a worker).
    resume_waiters: Vec<oneshot::Sender<()>>,
    /// New operations waiting to acquire a worker.
    acquire_waiters: Vec<oneshot::Sender<()>>,
}

#[derive(Clone, Copy)]
enum PermitPriority {
    Acquire,
    Resume,
}

/// Bounds the number of actively executing operations while prioritizing resuming operations
/// and recently queued nested acquisitions over older outer ones.
struct ConcurrencyLimiter {
    state: Mutex<ConcurrencyState>,
}

impl ConcurrencyLimiter {
    fn new(concurrency: usize) -> Arc<Self> {
        Arc::new(Self {
            state: Mutex::new(ConcurrencyState {
                available: concurrency,
                resume_waiters: Vec::new(),
                acquire_waiters: Vec::new(),
            }),
        })
    }

    async fn acquire(self: &Arc<Self>, priority: PermitPriority) -> ConcurrencyPermit {
        let rx = {
            let mut state = self.state.lock();
            if state.available > 0 {
                state.available -= 1;
                return ConcurrencyPermit {
                    limiter: Arc::clone(self),
                };
            }
            let (tx, rx) = oneshot::channel();
            match priority {
                PermitPriority::Acquire => state.acquire_waiters.push(tx),
                PermitPriority::Resume => state.resume_waiters.push(tx),
            }
            rx
        };
        let mut waiter = ConcurrencyWaiter {
            rx,
            limiter: Arc::clone(self),
            granted: false,
        };
        (&mut waiter.rx)
            .await
            .expect("concurrency permit sender is never dropped without sending");
        waiter.granted = true;
        ConcurrencyPermit {
            limiter: Arc::clone(self),
        }
    }

    fn release(&self) {
        let mut state = self.state.lock();
        // Resume operations that already hold a worker first so they can finish and free it,
        // then wake the most recent acquirer (LIFO) so nested evaluations finish before queued
        // outer ones boot additional workers.
        while let Some(tx) = state.resume_waiters.pop() {
            if tx.send(()).is_ok() {
                return;
            }
        }
        while let Some(tx) = state.acquire_waiters.pop() {
            if tx.send(()).is_ok() {
                return;
            }
        }
        state.available += 1;
    }
}

struct ConcurrencyWaiter {
    rx: oneshot::Receiver<()>,
    limiter: Arc<ConcurrencyLimiter>,
    granted: bool,
}

impl Drop for ConcurrencyWaiter {
    fn drop(&mut self) {
        if !self.granted {
            // Close first so a concurrent `release` skips this waiter and tries the next one.
            self.rx.close();
            if self.rx.try_recv().is_ok() {
                self.limiter.release();
            }
        }
    }
}

struct ConcurrencyPermit {
    limiter: Arc<ConcurrencyLimiter>,
}

impl Drop for ConcurrencyPermit {
    fn drop(&mut self) {
        self.limiter.release();
    }
}

/// The concurrency and bootup permits of a pool's workers: limits acquiring and booting workers,
/// and records it in the pool's stats. Clones share the same permits and stats.
#[derive(Clone)]
pub(crate) struct WorkerPermits {
    stats: Arc<Mutex<NodeJsPoolStats>>,
    /// Limits the number of concurrently active operations.
    concurrency: Arc<ConcurrencyLimiter>,
    /// Limits the number of workers that boot while operations wait for them.
    ///
    /// This ramps up slowly: it starts with a single permit. A boot for an operation keeps its
    /// permit until that operation (the worker's first, cold one) ends, and adds a permit once the
    /// worker has booted. Booting ahead of demand ([`Self::boot_ahead`]) releases its permit once
    /// the worker has booted, and doesn't add one, and neither does a failed or canceled boot. So
    /// booting workers and the cold operations that boots were for are limited to one more than
    /// the boots that have succeeded for operations so far. Operations also hold a concurrency
    /// permit, so that limiter caps them too, but booting ahead of demand doesn't take one.
    bootup_semaphore: Arc<Semaphore>,
}

impl WorkerPermits {
    pub(crate) fn new(stats: Arc<Mutex<NodeJsPoolStats>>, concurrency: usize) -> Self {
        Self {
            stats,
            concurrency: ConcurrencyLimiter::new(concurrency),
            bootup_semaphore: Arc::new(Semaphore::new(1)),
        }
    }

    /// Acquires a worker for an operation.
    ///
    /// Once a concurrency permit is available, calls `idle` to take an idle worker. If none is
    /// idle, waits for the future it returns to resolve to a worker, unless a bootup permit is
    /// available first and the pool's stats estimate that booting a new worker is faster. Then
    /// calls `boot` to boot a new worker, and keeps booting even if a worker becomes idle in the
    /// meantime.
    ///
    /// The operation is counted as a queued task from now on. The returned [`OperationPermits`]
    /// must be held until the operation ends.
    pub(crate) async fn acquire<T, W, B>(
        &self,
        idle: impl FnOnce() -> IdleWorker<T, W>,
        boot: impl FnOnce() -> B,
    ) -> Result<(T, OperationPermits)>
    where
        W: Future<Output = Result<T>>,
        B: Future<Output = Result<T>>,
    {
        let queued = QueuedTask::new(self.stats.clone());
        let concurrency_permit = self.concurrency.acquire(PermitPriority::Acquire).await;

        let wait = match idle() {
            IdleWorker::Ready(worker) => {
                return Ok((
                    worker,
                    queued.start(Arc::clone(&self.concurrency), concurrency_permit, None),
                ));
            }
            IdleWorker::Wait(wait) => wait,
        };

        let bootup = async {
            let permit = self.bootup_semaphore.clone().acquire_owned().await;
            let wait_time = self.stats.lock().wait_time_before_bootup();
            sleep(wait_time).await;
            permit
        };

        select! {
            worker = wait => {
                Ok((
                    worker?,
                    queued.start(Arc::clone(&self.concurrency), concurrency_permit, None),
                ))
            }
            bootup_permit = bootup => {
                let bootup_permit = bootup_permit.context("acquiring bootup permit")?;
                let worker = boot_worker(&self.stats, boot()).await?;
                self.bootup_semaphore.add_permits(1);
                Ok((
                    worker,
                    queued.start(
                        Arc::clone(&self.concurrency),
                        concurrency_permit,
                        Some(bootup_permit),
                    ),
                ))
            }
        }
    }

    /// Boots a worker ahead of demand, once a bootup permit is available.
    ///
    /// Returns `None` if the bootup semaphore was closed.
    #[cfg_attr(
        not(all(feature = "process_pool", not(target_family = "wasm"))),
        allow(dead_code)
    )]
    pub(crate) async fn boot_ahead<T>(
        &self,
        boot: impl Future<Output = Result<T>>,
    ) -> Option<Result<T>> {
        let _bootup_permit = self.bootup_semaphore.clone().acquire_owned().await.ok()?;
        Some(boot_worker(&self.stats, boot).await)
    }

    #[cfg(test)]
    pub(crate) fn available_bootup_permits(&self) -> usize {
        self.bootup_semaphore.available_permits()
    }
}

/// Runs `boot`, and records it in `stats`: as a booting worker while it runs, and then either its
/// bootup time if it succeeds, or the removal of the worker if it fails or is canceled.
async fn boot_worker<T>(
    stats: &Arc<Mutex<NodeJsPoolStats>>,
    boot: impl Future<Output = Result<T>>,
) -> Result<T> {
    /// Removes the booting worker again unless the boot succeeded.
    struct BootingWorker<'a> {
        stats: &'a Mutex<NodeJsPoolStats>,
        booted: bool,
    }

    impl Drop for BootingWorker<'_> {
        fn drop(&mut self) {
            if !self.booted {
                let mut stats = self.stats.lock();
                stats.finished_booting_worker();
                stats.remove_worker();
            }
        }
    }

    stats.lock().add_booting_worker();
    let mut booting = BootingWorker {
        stats,
        booted: false,
    };
    let start = Instant::now();
    let worker = boot.await?;
    let bootup_time = start.elapsed();
    {
        let mut stats = stats.lock();
        stats.add_bootup_time(bootup_time);
        stats.finished_booting_worker();
    }
    booting.booted = true;
    Ok(worker)
}

/// A queued task: an operation that is acquiring a worker. Dropping it removes the task again.
struct QueuedTask {
    /// `None` once the operation has started.
    stats: Option<Arc<Mutex<NodeJsPoolStats>>>,
}

impl QueuedTask {
    fn new(stats: Arc<Mutex<NodeJsPoolStats>>) -> Self {
        stats.lock().add_queued_task();
        Self { stats: Some(stats) }
    }

    /// The operation starts now: it remains a queued task until the returned permits are
    /// finished.
    fn start(
        mut self,
        concurrency: Arc<ConcurrencyLimiter>,
        concurrency_permit: ConcurrencyPermit,
        bootup_permit: Option<OwnedSemaphorePermit>,
    ) -> OperationPermits {
        let fresh = bootup_permit.is_some();
        OperationPermits {
            concurrency,
            concurrency_permit: Some(concurrency_permit),
            _bootup_permit: bootup_permit,
            fresh,
            stats: self.stats.take().expect("a queued task starts only once"),
            start: Instant::now(),
            elapsed: None,
        }
    }
}

impl Drop for QueuedTask {
    fn drop(&mut self) {
        if let Some(stats) = &self.stats {
            stats.lock().remove_queued_task();
        }
    }
}

/// The permits of a running operation. Releases them when dropped, and records the operation's
/// time in the pool's stats when the operation is finished.
pub(crate) struct OperationPermits {
    concurrency: Arc<ConcurrencyLimiter>,
    concurrency_permit: Option<ConcurrencyPermit>,
    _bootup_permit: Option<OwnedSemaphorePermit>,
    fresh: bool,
    stats: Arc<Mutex<NodeJsPoolStats>>,
    start: Instant,
    /// The recorded time, once the operation is finished.
    elapsed: Option<Duration>,
}

impl OperationPermits {
    /// Temporarily releases the concurrency permit while the operation awaits a Rust-side request
    /// (such as `importModule`), allowing nested pool operations to acquire a worker.
    pub(crate) fn release_concurrency_permit(&mut self) {
        self.concurrency_permit.take();
    }

    /// Reacquires the concurrency permit after a Rust-side request finishes, before resuming the
    /// Node.js worker.
    pub(crate) async fn acquire_concurrency_permit(&mut self) {
        if self.concurrency_permit.is_none() {
            let permit = self.concurrency.acquire(PermitPriority::Resume).await;
            self.concurrency_permit = Some(permit);
        }
    }

    /// Records the time since the operation started, as a cold operation if its worker was booted
    /// for it and as a warm one otherwise, and returns that time.
    ///
    /// Records only once: called again, this returns the time recorded the first time. Dropping
    /// the permits finishes the operation too.
    pub(crate) fn finish(&mut self) -> Duration {
        *self.elapsed.get_or_insert_with(|| {
            let elapsed = self.start.elapsed();
            let mut stats = self.stats.lock();
            if self.fresh {
                stats.add_cold_process_time(elapsed);
            } else {
                stats.add_warm_process_time(elapsed);
            }
            elapsed
        })
    }
}

impl Drop for OperationPermits {
    fn drop(&mut self) {
        self.finish();
    }
}

#[cfg(test)]
mod tests {
    use std::{
        future::{Pending, pending},
        sync::atomic::{AtomicBool, Ordering},
    };

    use anyhow::anyhow;
    use tokio::{sync::oneshot, time::timeout};

    use super::*;
    use crate::pool_stats::PoolStatsSnapshot;

    const MS: Duration = Duration::from_millis(1);

    fn worker_permits(concurrency: usize) -> (WorkerPermits, Arc<Mutex<NodeJsPoolStats>>) {
        let stats: Arc<Mutex<NodeJsPoolStats>> = Default::default();
        (WorkerPermits::new(stats.clone(), concurrency), stats)
    }

    fn snapshot(stats: &Mutex<NodeJsPoolStats>) -> PoolStatsSnapshot {
        stats.lock().snapshot()
    }

    /// No worker is idle, and none becomes idle.
    fn none_idle() -> IdleWorker<u32, Pending<Result<u32>>> {
        IdleWorker::Wait(pending())
    }

    async fn boot_after(time: Duration, worker: u32) -> Result<u32> {
        sleep(time).await;
        Ok(worker)
    }

    /// Holds the only bootup permit of `worker_permits` with a boot that never ends, so that
    /// acquiring can only get idle workers.
    async fn block_bootup(worker_permits: &WorkerPermits) {
        let blocker = worker_permits.clone();
        tokio::spawn(async move { blocker.boot_ahead(pending::<Result<u32>>()).await });
        while worker_permits.available_bootup_permits() > 0 {
            tokio::task::yield_now().await;
        }
    }

    #[tokio::test(start_paused = true)]
    async fn boot_and_cold_operation_record_their_times() {
        let (worker_permits, stats) = worker_permits(2);
        let (worker, mut permits) = worker_permits
            .acquire(none_idle, || boot_after(30 * MS, 1))
            .await
            .unwrap();
        assert_eq!(worker, 1);
        let booted = snapshot(&stats);
        assert_eq!(booted.bootup_count, 1);
        assert_eq!(booted.total_bootup_time, 30 * MS);
        assert_eq!(booted.workers, 1);
        assert_eq!(booted.booting_workers, 0);
        assert_eq!(booted.queued_tasks, 1);

        sleep(40 * MS).await;
        assert_eq!(permits.finish(), 40 * MS);
        // Finishing again records nothing more.
        assert_eq!(permits.finish(), 40 * MS);
        drop(permits);
        let finished = snapshot(&stats);
        assert_eq!(finished.cold_operation_count, 1);
        assert_eq!(finished.total_cold_operation_time, 40 * MS);
        assert_eq!(finished.warm_operation_count, 0);
        assert_eq!(finished.queued_tasks, 0);
        assert_eq!(finished.workers, 1);
    }

    #[tokio::test(start_paused = true)]
    async fn ready_idle_worker_records_a_warm_operation_without_booting() {
        let (worker_permits, stats) = worker_permits(2);
        let booted = AtomicBool::new(false);
        let (worker, permits) = worker_permits
            .acquire(
                || IdleWorker::<_, Pending<_>>::Ready(7),
                || {
                    booted.store(true, Ordering::Relaxed);
                    boot_after(MS, 1)
                },
            )
            .await
            .unwrap();
        assert_eq!(worker, 7);
        assert!(!booted.load(Ordering::Relaxed));

        sleep(15 * MS).await;
        drop(permits);
        let finished = snapshot(&stats);
        assert_eq!(finished.warm_operation_count, 1);
        assert_eq!(finished.total_warm_operation_time, 15 * MS);
        assert_eq!(finished.cold_operation_count, 0);
        assert_eq!(finished.bootup_count, 0);
        assert_eq!(finished.queued_tasks, 0);
        assert_eq!(worker_permits.available_bootup_permits(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn worker_that_becomes_idle_is_used() {
        let (worker_permits, stats) = worker_permits(2);
        block_bootup(&worker_permits).await;
        let (tx, rx) = oneshot::channel();
        tokio::spawn(async move {
            sleep(10 * MS).await;
            tx.send(3).unwrap();
        });
        let (worker, permits) = worker_permits
            .acquire(
                || IdleWorker::Wait(async { Ok(rx.await?) }),
                || boot_after(MS, 1),
            )
            .await
            .unwrap();
        assert_eq!(worker, 3);
        drop(permits);
        let finished = snapshot(&stats);
        assert_eq!(finished.warm_operation_count, 1);
        assert_eq!(finished.total_warm_operation_time, Duration::ZERO);
        assert_eq!(finished.queued_tasks, 0);
    }

    #[tokio::test(start_paused = true)]
    async fn selected_boot_completes_when_a_worker_becomes_idle_meanwhile() {
        let (worker_permits, stats) = worker_permits(2);
        let (tx, rx) = oneshot::channel::<u32>();
        let returned = tokio::spawn(async move {
            sleep(10 * MS).await;
            tx.send(3).is_ok()
        });
        let (worker, permits) = worker_permits
            .acquire(
                || IdleWorker::Wait(async { Ok(rx.await?) }),
                || boot_after(50 * MS, 1),
            )
            .await
            .unwrap();
        assert_eq!(worker, 1);
        // The wait was dropped when the boot was selected, before the worker became idle.
        assert!(!returned.await.unwrap());
        drop(permits);
        let finished = snapshot(&stats);
        assert_eq!(finished.bootup_count, 1);
        assert_eq!(finished.cold_operation_count, 1);
    }

    #[tokio::test(start_paused = true)]
    async fn failed_boot_removes_the_worker_and_the_queued_task() {
        let (worker_permits, stats) = worker_permits(2);
        let result = worker_permits
            .acquire(none_idle, || async {
                sleep(10 * MS).await;
                Err::<u32, _>(anyhow!("boot failed"))
            })
            .await;
        assert!(result.is_err());
        let after = snapshot(&stats);
        assert_eq!(after.workers, 0);
        assert_eq!(after.booting_workers, 0);
        assert_eq!(after.bootup_count, 0);
        assert_eq!(after.queued_tasks, 0);
        // A failed boot doesn't add a bootup permit.
        assert_eq!(worker_permits.available_bootup_permits(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn canceled_boot_removes_the_worker_and_the_queued_task() {
        let (worker_permits, stats) = worker_permits(2);
        let result = timeout(
            5 * MS,
            worker_permits.acquire(none_idle, || boot_after(30 * MS, 1)),
        )
        .await;
        assert!(result.is_err());
        let after = snapshot(&stats);
        assert_eq!(after.workers, 0);
        assert_eq!(after.booting_workers, 0);
        assert_eq!(after.bootup_count, 0);
        assert_eq!(after.queued_tasks, 0);
        assert_eq!(worker_permits.available_bootup_permits(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn canceled_acquisitions_remove_their_queued_task() {
        let (worker_permits, stats) = worker_permits(1);
        let (_, permits) = worker_permits
            .acquire(
                || IdleWorker::<_, Pending<_>>::Ready(1),
                || boot_after(MS, 2),
            )
            .await
            .unwrap();

        // Waiting for the concurrency permit.
        let waiting = timeout(
            10 * MS,
            worker_permits.acquire(none_idle, || boot_after(MS, 2)),
        )
        .await;
        assert!(waiting.is_err());
        assert_eq!(snapshot(&stats).queued_tasks, 1);
        drop(permits);
        assert_eq!(snapshot(&stats).queued_tasks, 0);

        // Waiting for an idle worker.
        block_bootup(&worker_permits).await;
        let waiting = timeout(
            10 * MS,
            worker_permits.acquire(none_idle, || boot_after(MS, 2)),
        )
        .await;
        assert!(waiting.is_err());
        assert_eq!(snapshot(&stats).queued_tasks, 0);
    }

    #[tokio::test(start_paused = true)]
    async fn failed_wait_for_an_idle_worker_removes_the_queued_task() {
        let (worker_permits, stats) = worker_permits(2);
        block_bootup(&worker_permits).await;
        let result = worker_permits
            .acquire(
                || IdleWorker::Wait(async { Err::<u32, _>(anyhow!("pool closed")) }),
                || boot_after(MS, 1),
            )
            .await;
        assert!(result.is_err());
        assert_eq!(snapshot(&stats).queued_tasks, 0);
    }

    #[tokio::test(start_paused = true)]
    async fn bootup_permits_ramp_up_with_boots_for_operations() {
        let (worker_permits, _stats) = worker_permits(4);
        let (_, permits) = worker_permits
            .acquire(none_idle, || boot_after(MS, 1))
            .await
            .unwrap();
        // The cold operation keeps its bootup permit, and the boot added one.
        assert_eq!(worker_permits.available_bootup_permits(), 1);
        drop(permits);
        assert_eq!(worker_permits.available_bootup_permits(), 2);
    }

    #[tokio::test(start_paused = true)]
    async fn boot_ahead_records_the_boot_without_adding_a_permit() {
        let (worker_permits, stats) = worker_permits(2);
        let worker = worker_permits.boot_ahead(boot_after(20 * MS, 1)).await;
        assert_eq!(worker.unwrap().unwrap(), 1);
        let after = snapshot(&stats);
        assert_eq!(after.bootup_count, 1);
        assert_eq!(after.total_bootup_time, 20 * MS);
        assert_eq!(after.workers, 1);
        assert_eq!(after.booting_workers, 0);
        assert_eq!(after.queued_tasks, 0);
        assert_eq!(worker_permits.available_bootup_permits(), 1);

        let failed = worker_permits
            .boot_ahead(async { Err::<u32, _>(anyhow!("boot failed")) })
            .await;
        assert!(failed.unwrap().is_err());
        let after = snapshot(&stats);
        assert_eq!(after.workers, 1);
        assert_eq!(after.booting_workers, 0);
        assert_eq!(worker_permits.available_bootup_permits(), 1);
    }

    #[tokio::test(start_paused = true)]
    async fn wait_before_bootup_uses_the_recorded_times() {
        let (worker_permits, stats) = worker_permits(2);
        let (_, permits) = worker_permits
            .acquire(none_idle, || boot_after(30 * MS, 1))
            .await
            .unwrap();
        sleep(40 * MS).await;
        drop(permits);
        let (_, permits) = worker_permits
            .acquire(
                || IdleWorker::<_, Pending<_>>::Ready(1),
                || boot_after(MS, 2),
            )
            .await
            .unwrap();
        sleep(10 * MS).await;
        drop(permits);

        // With one worker and nothing queued, a task runs on the warm worker in 10ms, while
        // booting a worker for it takes 30ms + 40ms. The wait is halfway between both.
        assert_eq!(stats.lock().wait_time_before_bootup(), 40 * MS);

        // Without recorded times, the defaults (200ms bootup, 100ms cold and warm operations)
        // give 200ms.
        let mut defaults = NodeJsPoolStats::default();
        defaults.add_booting_worker();
        defaults.finished_booting_worker();
        assert_eq!(defaults.wait_time_before_bootup(), 200 * MS);
    }

    #[tokio::test(start_paused = true)]
    async fn releasing_concurrency_permit_allows_nested_acquisition_and_prioritizes_resume() {
        let (worker_permits, _stats) = worker_permits(1);
        let (_, mut outer_permits) = worker_permits
            .acquire(
                || IdleWorker::<_, Pending<_>>::Ready(1),
                || boot_after(MS, 2),
            )
            .await
            .unwrap();

        // An unrelated outer operation waits in the acquire queue.
        let mut queued_outer = Box::pin(worker_permits.acquire(
            || IdleWorker::<_, Pending<_>>::Ready(3),
            || boot_after(MS, 4),
        ));
        assert!(futures::poll!(queued_outer.as_mut()).is_pending());

        // A more recent nested operation enters the acquire queue (LIFO) while outer holds the
        // permit.
        let mut nested = Box::pin(worker_permits.acquire(
            || IdleWorker::<_, Pending<_>>::Ready(2),
            || boot_after(MS, 5),
        ));
        assert!(futures::poll!(nested.as_mut()).is_pending());

        // Releasing the outer concurrency permit wakes the nested acquisition (LIFO) before
        // `queued_outer`.
        outer_permits.release_concurrency_permit();
        let (nested_worker, nested_permits) = timeout(MS, nested)
            .await
            .expect("nested acquisition should succeed once outer releases its permit")
            .unwrap();
        assert_eq!(nested_worker, 2);

        // Outer tries to reacquire before resuming; it must wait until `nested_permits` drops.
        let mut resume = Box::pin(outer_permits.acquire_concurrency_permit());
        assert!(futures::poll!(resume.as_mut()).is_pending());
        assert!(futures::poll!(queued_outer.as_mut()).is_pending());

        // Dropping `nested_permits` wakes `resume` (Resume priority) before `queued_outer`.
        drop(nested_permits);
        timeout(MS, resume)
            .await
            .expect("resuming operation should be woken before queued outer acquisition");
        assert!(futures::poll!(queued_outer.as_mut()).is_pending());

        // Dropping `outer_permits` finally lets `queued_outer` proceed.
        drop(outer_permits);
        let (queued_worker, _) = timeout(MS, queued_outer)
            .await
            .expect("queued outer acquisition should succeed once outer finishes")
            .unwrap();
        assert_eq!(queued_worker, 3);
    }

    #[tokio::test(start_paused = true)]
    async fn dropped_concurrency_waiter_does_not_leak_permit() {
        let (worker_permits, _stats) = worker_permits(1);
        let (_, permits) = worker_permits
            .acquire(
                || IdleWorker::<_, Pending<_>>::Ready(1),
                || boot_after(MS, 2),
            )
            .await
            .unwrap();

        let mut waiting = Box::pin(worker_permits.acquire(
            || IdleWorker::<_, Pending<_>>::Ready(2),
            || boot_after(MS, 3),
        ));
        assert!(futures::poll!(waiting.as_mut()).is_pending());

        // Drop `permits` (which sends to `waiting`), then drop `waiting` before polling it again.
        drop(permits);
        drop(waiting);

        let (worker, _) = timeout(
            MS,
            worker_permits.acquire(
                || IdleWorker::<_, Pending<_>>::Ready(3),
                || boot_after(MS, 4),
            ),
        )
        .await
        .expect("permit must not leak when a woken waiter is dropped")
        .unwrap();
        assert_eq!(worker, 3);
    }
}
