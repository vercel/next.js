use std::{cmp::max, fmt::Debug, time::Duration};

#[derive(Default)]
pub(crate) struct NodeJsPoolStats {
    total_bootup_time: Duration,
    bootup_count: u32,
    total_cold_process_time: Duration,
    cold_process_count: u32,
    total_warm_process_time: Duration,
    warm_process_count: u32,
    workers: u32,
    booting_workers: u32,
    queued_tasks: u32,
}

impl NodeJsPoolStats {
    #[allow(unused)]
    pub(crate) fn add_bootup_time(&mut self, time: Duration) {
        self.total_bootup_time += time;
        self.bootup_count += 1;
    }

    #[cfg(any(feature = "process_pool", feature = "worker_pool"))]
    pub(crate) fn add_booting_worker(&mut self) {
        self.booting_workers += 1;
        self.workers += 1;
    }

    #[cfg(any(feature = "process_pool", feature = "worker_pool"))]
    pub(crate) fn finished_booting_worker(&mut self) {
        self.booting_workers = self.booting_workers.saturating_sub(1);
    }

    #[cfg(any(feature = "process_pool", feature = "worker_pool"))]
    pub(crate) fn remove_worker(&mut self) {
        self.remove_workers(1);
    }

    #[cfg(any(feature = "process_pool", feature = "worker_pool"))]
    pub(crate) fn remove_workers(&mut self, count: usize) {
        let count = u32::try_from(count).unwrap_or(u32::MAX);
        self.workers = self.workers.saturating_sub(count);
    }

    #[allow(unused)]
    pub(crate) fn add_queued_task(&mut self) {
        self.queued_tasks += 1;
    }

    /// Removes a queued task that ended without running, e.g. because acquiring a worker failed
    /// or was canceled.
    #[allow(unused)]
    pub(crate) fn remove_queued_task(&mut self) {
        self.queued_tasks = self.queued_tasks.saturating_sub(1);
    }

    #[allow(unused)]
    pub(crate) fn add_cold_process_time(&mut self, time: Duration) {
        self.total_cold_process_time += time;
        self.cold_process_count += 1;
        self.queued_tasks = self.queued_tasks.saturating_sub(1);
    }

    #[allow(unused)]
    pub(crate) fn add_warm_process_time(&mut self, time: Duration) {
        self.total_warm_process_time += time;
        self.warm_process_count += 1;
        self.queued_tasks = self.queued_tasks.saturating_sub(1);
    }

    fn estimated_bootup_time(&self) -> Duration {
        if self.bootup_count == 0 {
            Duration::from_millis(200)
        } else {
            self.total_bootup_time / self.bootup_count
        }
    }

    fn estimated_warm_process_time(&self) -> Duration {
        if self.warm_process_count == 0 {
            self.estimated_cold_process_time()
        } else {
            self.total_warm_process_time / self.warm_process_count
        }
    }

    fn estimated_cold_process_time(&self) -> Duration {
        if self.cold_process_count == 0 {
            // We assume cold processing is half of bootup time
            self.estimated_bootup_time() / 2
        } else {
            self.total_cold_process_time / self.cold_process_count
        }
    }

    #[allow(unused)]
    pub(crate) fn wait_time_before_bootup(&self) -> Duration {
        if self.workers == 0 {
            return Duration::ZERO;
        }
        let booting_workers = self.booting_workers;
        let workers = self.workers;
        let warm_process_time = self.estimated_warm_process_time();
        let expected_completion = self.expected_completion(workers, booting_workers);

        let new_process_duration =
            self.estimated_bootup_time() + self.estimated_cold_process_time();
        if expected_completion + warm_process_time < new_process_duration {
            // Running the task with the existing warm pool is faster
            return (expected_completion + warm_process_time + new_process_duration) / 2;
        }

        let expected_completion_with_additional_worker = max(
            new_process_duration,
            self.expected_completion(workers + 1, booting_workers + 1),
        );
        if expected_completion > expected_completion_with_additional_worker {
            // Scaling up the pool would help to complete work faster
            return Duration::ZERO;
        }

        // It's expected to be faster if we queue the task
        (expected_completion + expected_completion_with_additional_worker) / 2
    }

    fn expected_completion(&self, workers: u32, booting_workers: u32) -> Duration {
        if workers == 0 {
            return Duration::MAX;
        }
        let bootup_time = self.estimated_bootup_time();
        let cold_process_time = self.estimated_cold_process_time();
        let warm_process_time = self.estimated_warm_process_time();
        let expected_full_workers_in = booting_workers * (bootup_time / 2 + cold_process_time);
        let expected_completed_task_until_full_workers = {
            let millis = max(1, warm_process_time.as_millis());
            let ready_workers = workers - booting_workers;
            (expected_full_workers_in.as_millis() / millis) as u32 * ready_workers
        };
        let remaining_tasks = self
            .queued_tasks
            .saturating_sub(expected_completed_task_until_full_workers);
        if remaining_tasks > 0 {
            expected_full_workers_in + warm_process_time * remaining_tasks / workers
        } else {
            warm_process_time * self.queued_tasks / workers
        }
    }

    #[cfg(all(
        test,
        any(
            all(feature = "process_pool", not(target_family = "wasm")),
            feature = "worker_pool"
        )
    ))]
    pub(crate) fn snapshot(&self) -> PoolStatsSnapshot {
        PoolStatsSnapshot {
            bootup_count: self.bootup_count,
            warm_operation_count: self.warm_process_count,
            cold_operation_count: self.cold_process_count,
            workers: self.workers,
            booting_workers: self.booting_workers,
            queued_tasks: self.queued_tasks,
            total_bootup_time: self.total_bootup_time,
            total_cold_operation_time: self.total_cold_process_time,
            total_warm_operation_time: self.total_warm_process_time,
        }
    }
}

impl Debug for NodeJsPoolStats {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("NodeJsPoolStats")
            .field("queued_tasks", &self.queued_tasks)
            .field("workers", &self.workers)
            .field("booting_workers", &self.booting_workers)
            .field(
                "expected_completion",
                &self.expected_completion(self.workers, self.booting_workers),
            )
            .field("bootup_time", &self.estimated_bootup_time())
            .field("cold_process_time", &self.estimated_cold_process_time())
            .field("warm_process_time", &self.estimated_warm_process_time())
            .field("bootup_count", &self.bootup_count)
            .field("cold_process_count", &self.cold_process_count)
            .field("warm_process_count", &self.warm_process_count)
            .finish()
    }
}

/// A snapshot of pool statistics for tests.
#[cfg(all(
    test,
    any(
        all(feature = "process_pool", not(target_family = "wasm")),
        feature = "worker_pool"
    )
))]
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct PoolStatsSnapshot {
    /// Total number of processes ever successfully booted.
    pub(crate) bootup_count: u32,
    /// Number of completed operations that reused an idle process.
    pub(crate) warm_operation_count: u32,
    /// Number of completed operations that spawned a fresh process.
    pub(crate) cold_operation_count: u32,
    /// Current number of tracked workers (booting + idle + in-use).
    pub(crate) workers: u32,
    /// Current number of workers still booting.
    pub(crate) booting_workers: u32,
    /// Current number of operations that are acquiring a worker or running.
    pub(crate) queued_tasks: u32,
    /// Total time spent booting workers successfully.
    pub(crate) total_bootup_time: Duration,
    /// Total time of the completed operations that spawned a fresh process.
    pub(crate) total_cold_operation_time: Duration,
    /// Total time of the completed operations that reused an idle process.
    pub(crate) total_warm_operation_time: Duration,
}
