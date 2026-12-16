use napi_derive::napi;
use turbo_tasks_malloc::TurboMalloc;

/// Memory left under one limit: physical memory, or a cgroup's limit.
#[napi(object, object_from_js = false)]
pub struct NapiMemoryHeadroom {
    /// Bytes still available under `limit`.
    pub available: f64,
    /// The limit in bytes.
    pub limit: f64,
}

/// See [`TurboMalloc::memory_sample`].
#[napi(object, object_from_js = false)]
pub struct NapiMemorySample {
    /// Every limit the process is bound by: physical memory first, then each
    /// cgroup level with a limit below physical memory (Linux only).
    pub headroom: Vec<NapiMemoryHeadroom>,
    /// Percentage of the last 10 seconds in which some tasks were stalled
    /// waiting on memory (Linux pressure stall information).
    pub stall_some: Option<f64>,
    /// Percentage of the last 10 seconds in which all tasks were stalled
    /// waiting on memory (Linux pressure stall information).
    pub stall_full: Option<f64>,
}

/// Samples how much memory is left to this process and, on Linux, how much
/// tasks stall waiting on memory. Returns `null` where this isn't supported.
#[napi]
pub fn get_memory_sample() -> Option<NapiMemorySample> {
    let sample = TurboMalloc::memory_sample()?;
    Some(NapiMemorySample {
        headroom: sample
            .headroom
            .iter()
            .map(|h| NapiMemoryHeadroom {
                // Byte counts are far below 2^53, so they're exact as JS numbers.
                available: h.available as f64,
                limit: h.limit as f64,
            })
            .collect(),
        stall_some: sample.stall.map(|s| s.some),
        stall_full: sample.stall.map(|s| s.full),
    })
}
