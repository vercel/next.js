/**
 * Decides how many pages a static generation worker renders at once.
 *
 * The controller raises concurrency while the worker's event loop has idle
 * time (pages are waiting on I/O, so more pages fit) and there is memory
 * headroom for more pages, and lowers it when the worker becomes CPU bound or
 * gets close to its memory limit.
 *
 * At `highWater` the worker pauses admission until memory usage falls to
 * `lowWater`. At `criticalWater` it also shrinks its window so in-flight
 * pages can finish and free memory.
 *
 * This class is pure: it has no timers and reads no globals, so it can be
 * unit tested with synthetic samples.
 */

export type AdmissionConfig = {
  /** Smallest window when the worker is not under memory pressure. */
  minConcurrency: number
  initialConcurrency: number
  maxConcurrency: number
  /** Raise the window below this fraction of time the event loop is active. */
  eventLoopUtilizationTarget: number
  /** Stop taking new pages above this share of the memory limit. */
  highWater: number
  /** Take new pages again below this share of the memory limit. */
  lowWater: number
  /** Shrink the window above this share of the memory limit. */
  criticalWater: number
  /**
   * Only grow if the headroom covers the estimated memory of the new pages
   * times this factor.
   */
  safetyMargin: number
  /** Minimum time between window changes. */
  adjustIntervalMs: number
}

export const DEFAULT_ADAPTIVE_MAX_CONCURRENCY = 64

export function createAdmissionConfig(options: {
  maxConcurrency?: number
}): AdmissionConfig {
  const maxConcurrency = Math.max(
    1,
    options.maxConcurrency ?? DEFAULT_ADAPTIVE_MAX_CONCURRENCY
  )
  return {
    // When CPU bound, give back windows grown for I/O, but never go below the
    // fixed window the non-adaptive path uses. A smaller window measured
    // ~2x slower on a large docs app whose pages look CPU bound by event
    // loop utilization yet still overlap short waits.
    minConcurrency: Math.min(8, maxConcurrency),
    initialConcurrency: Math.min(8, maxConcurrency),
    maxConcurrency,
    eventLoopUtilizationTarget: 0.8,
    highWater: 0.75,
    lowWater: 0.65,
    criticalWater: 0.9,
    safetyMargin: 1.5,
    adjustIntervalMs: 200,
  }
}

export type AdmissionSample = {
  now: number
  /** Fraction of the last sampling interval the event loop was active (0–1). */
  eventLoopUtilization: number
  heapUsed: number
  /** Advisory heap observation when a major GC notification was delivered. */
  postGcHeap: number | undefined
  /** Allocated memory: JS heap plus external (buffer) memory. */
  rss: number
  /**
   * Resident set size. It rarely shrinks after a burst, so it doesn't drive
   * admission, but the window doesn't grow while it is above `criticalWater`
   * of `rssLimit`: running as many pages as before reuses memory the process
   * already holds, while running more would grow it.
   */
  rawRss?: number
  /** Pages currently rendering. */
  running: number
  /** V8 heap limit. */
  heapLimit: number
  /** RSS budget for this worker, if one applies. */
  rssLimit: number | undefined
}

export type AdmissionState = {
  limit: number
  saturated: boolean
  /** Memory usage as a share of the tightest limit, 0..1+. */
  memoryUsage: number
  /** Estimated heap per in-flight page, in bytes. */
  memoryPerPage: number | undefined
  /** Estimated heap with no pages in flight, in bytes. */
  baselineHeap: number | undefined
  eventLoopUtilization: number
}

const NEW_SAMPLE_WEIGHT = 0.2

/**
 * Computes an exponentially weighted moving average. Each update gives the
 * new sample 20% weight and the previous estimate 80%.
 */
function exponentialMovingAverage(
  previous: number | undefined,
  value: number
): number {
  return previous === undefined
    ? value
    : previous + NEW_SAMPLE_WEIGHT * (value - previous)
}

export class AdmissionController {
  private limit: number
  /** Largest window used so far. */
  private maxLimitUsed: number
  private saturated = false
  private memoryUsage = 0
  private memoryPerPage: number | undefined
  private baselineHeap: number | undefined
  private lastAdjust = -Infinity
  private lastEventLoopUtilization = 0
  private lastPostGcHeap: number | undefined

  constructor(private readonly config: AdmissionConfig) {
    this.limit = config.initialConcurrency
    this.maxLimitUsed = this.limit
  }

  get state(): AdmissionState {
    return {
      limit: this.limit,
      saturated: this.saturated,
      memoryUsage: this.memoryUsage,
      memoryPerPage: this.memoryPerPage,
      baselineHeap: this.baselineHeap,
      eventLoopUtilization: this.lastEventLoopUtilization,
    }
  }

  /** Current window: how many pages may render at once. */
  get concurrency(): number {
    return this.limit
  }

  update(sample: AdmissionSample): void {
    const { config } = this
    this.lastEventLoopUtilization = sample.eventLoopUtilization

    const heapUsage = sample.heapUsed / sample.heapLimit
    const rssUsage =
      sample.rssLimit === undefined
        ? 0
        : sample.rssLimit <= 0
          ? 1
          : sample.rss / sample.rssLimit
    const usage = Math.max(heapUsage, rssUsage)
    this.memoryUsage = usage

    // Estimate the baseline from GC observations while (almost) nothing is in
    // flight, and the per-page cost from the heap above that estimate. These
    // observations include allocations made before notification delivery.
    if (
      sample.postGcHeap !== undefined &&
      sample.postGcHeap !== this.lastPostGcHeap
    ) {
      this.lastPostGcHeap = sample.postGcHeap
      if (this.baselineHeap === undefined) {
        this.baselineHeap = sample.postGcHeap
      } else if (sample.running <= 1) {
        // A GC with nothing in flight measures the baseline directly.
        this.baselineHeap = exponentialMovingAverage(
          this.baselineHeap,
          sample.postGcHeap
        )
      } else {
        // With pages in flight, a post-GC heap is an upper bound.
        this.baselineHeap = Math.min(this.baselineHeap, sample.postGcHeap)
      }
    }
    if (sample.running > 0 && this.baselineHeap !== undefined) {
      const perPage =
        Math.max(0, sample.heapUsed - this.baselineHeap) / sample.running
      // Be conservative: take increases right away, decay slowly.
      this.memoryPerPage =
        this.memoryPerPage === undefined || perPage > this.memoryPerPage
          ? perPage
          : exponentialMovingAverage(this.memoryPerPage, perPage)
    }

    // Pause admission at the high threshold and resume at the lower one.
    // This avoids repeatedly pausing and resuming near a single cutoff.
    if (usage >= config.highWater) {
      this.saturated = true
    } else if (usage <= config.lowWater) {
      this.saturated = false
    }

    if (sample.now - this.lastAdjust < config.adjustIntervalMs) return

    if (usage >= config.criticalWater) {
      // Let in-flight pages drain: halve the window below what's running.
      const next = Math.max(
        1,
        Math.floor(Math.min(this.limit, sample.running) / 2)
      )
      if (next !== this.limit) {
        this.limit = next
        this.lastAdjust = sample.now
      }
      return
    }

    if (this.saturated) {
      // Stop adding, but don't punish pages that are already running.
      const next = Math.max(
        1,
        Math.min(this.limit, Math.max(1, sample.running))
      )
      if (next !== this.limit) {
        this.limit = next
        this.lastAdjust = sample.now
      }
      return
    }

    const rawRssHigh =
      sample.rssLimit !== undefined &&
      sample.rawRss !== undefined &&
      sample.rawRss >= config.criticalWater * sample.rssLimit

    // With RSS near the budget, only grow back to windows we already used:
    // they reuse memory the process holds, while larger ones would grow it.
    const growthCap = rawRssHigh
      ? Math.min(config.maxConcurrency, this.maxLimitUsed)
      : config.maxConcurrency

    const floor = Math.min(config.minConcurrency, config.maxConcurrency)
    const canGrowForIo =
      sample.eventLoopUtilization < config.eventLoopUtilizationTarget
    const windowFull = sample.running >= this.limit
    // Recover the minimum window after memory pressure, even when CPU bound.
    // Recovery still needs the same memory headroom as growth for I/O.
    if ((canGrowForIo || this.limit < floor) && windowFull) {
      const step = Math.max(1, Math.ceil(this.limit * 0.25))
      const headroom = Math.min(
        config.highWater * sample.heapLimit - sample.heapUsed,
        sample.rssLimit !== undefined
          ? config.highWater * sample.rssLimit - sample.rss
          : Infinity
      )
      const needed = (this.memoryPerPage ?? 0) * config.safetyMargin * step
      // Until we have a per-page estimate, only grow while well below the
      // low-water mark.
      const memoryAllows =
        this.memoryPerPage === undefined
          ? usage < config.lowWater * 0.75
          : headroom > needed
      if (memoryAllows && this.limit < growthCap) {
        const target = canGrowForIo ? growthCap : Math.min(growthCap, floor)
        this.limit = Math.min(target, this.limit + step)
        this.maxLimitUsed = Math.max(this.maxLimitUsed, this.limit)
        this.lastAdjust = sample.now
      }
      return
    }

    if (
      sample.eventLoopUtilization >
      Math.min(0.98, config.eventLoopUtilizationTarget + 0.1)
    ) {
      // CPU bound: windows grown for I/O only add memory and latency now.
      if (this.limit > floor) {
        this.limit = Math.max(floor, this.limit - 1)
        this.lastAdjust = sample.now
      }
    }
  }

  /**
   * How many more pages this worker can accept given what is running and
   * already queued. The allowance lets page jobs sent by the parent wait in
   * the worker's local render queue beyond the current concurrency limit.
   */
  acceptable(
    running: number,
    queued: number,
    queuedPageAllowance: number
  ): number {
    const { config } = this
    if (this.memoryUsage >= config.criticalWater || this.saturated) {
      // Always allow one page on an idle worker so the build makes progress.
      return running + queued === 0 ? 1 : 0
    }
    return Math.max(0, this.limit + queuedPageAllowance - running - queued)
  }
}
