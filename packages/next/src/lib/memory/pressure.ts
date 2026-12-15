import createDebug from 'next/dist/compiled/debug'
import { getBindingsSync } from '../../build/swc'

const debug = createDebug('next:memory-pressure')

/**
 * How much memory the system has left, from least to most urgent:
 * - `none`: nothing to do.
 * - `moderate`: trade some speed for memory where it's cheap, e.g. don't
 *   start new memory-hungry work until other work has released its memory.
 * - `critical`: memory is about to run out.
 */
export type MemoryPressureLevel = 'none' | 'moderate' | 'critical'

/** Memory left under one limit: physical memory, or a cgroup's limit. */
export interface MemoryHeadroom {
  /** Bytes still available under `limit`. */
  available: number
  /** The limit in bytes. */
  limit: number
}

export interface MemorySample {
  /**
   * Smallest fraction of a limit still available, across `headroom` (for
   * logging).
   */
  availableFraction: number
  /**
   * Every limit the build is bound by: physical memory first, then each
   * cgroup level with a limit below it.
   */
  headroom: MemoryHeadroom[]
  /**
   * Linux pressure stall information: the percentage of the last 10 seconds in
   * which some (`some`) or all (`full`) tasks were stalled waiting on memory.
   * `undefined` where PSI isn't available.
   */
  stallSome?: number
  stallFull?: number
}

/**
 * Sample how much memory is left and, on Linux, how much tasks stall on it.
 *
 * The sampling is implemented natively (`TurboMalloc::memory_sample` in
 * `turbo-tasks-malloc`), which Turbopack also uses to decide when to evict
 * memory: on Linux it reads `/proc/meminfo`, the limits of the process's
 * memory cgroup and its ancestors (cgroup v1 and v2), and pressure stall
 * information; on macOS and Windows the physical memory available.
 *
 * Returns `undefined` when there is no sample: the native bindings aren't
 * loaded, only the wasm bindings are available, or the platform isn't
 * supported. Memory pressure is then never reported.
 */
export function readMemorySample(): MemorySample | undefined {
  let native
  try {
    native = getBindingsSync().getMemorySample()
  } catch {
    return undefined
  }
  if (!native) return undefined
  const headroom = native.headroom.map(({ available, limit }) => ({
    available,
    limit,
  }))
  const availableFraction = Math.min(
    1,
    ...headroom
      .filter(({ limit }) => limit > 0)
      .map(({ available, limit }) => Math.min(1, available / limit))
  )
  return {
    availableFraction,
    headroom,
    stallSome: native.stallSome ?? undefined,
    stallFull: native.stallFull ?? undefined,
  }
}

function readEnvNumber(name: string, fallback: number, max = Infinity): number {
  const value = Number(process.env[name])
  return Number.isFinite(value) && value > 0 && value <= max ? value : fallback
}

const GiB = 1024 ** 3

interface HeadroomThreshold {
  /** Fraction of a limit. */
  fraction: number
  /** Absolute cap in bytes on `fraction` of a limit. */
  cap: number
}

/**
 * A headroom threshold: `fallback` of a limit, capped at `cap` bytes, unless
 * `envName` overrides the fraction (then it's not capped, so that pressure
 * can be forced on any machine).
 */
function readHeadroomThreshold(
  envName: string,
  fallback: number,
  cap: number
): HeadroomThreshold {
  const fraction = readEnvNumber(envName, NaN, 1)
  return Number.isNaN(fraction)
    ? { fraction: fallback, cap }
    : { fraction, cap: Infinity }
}

/**
 * Keep the critical threshold from exceeding the moderate one. An explicitly
 * overridden (uncapped) critical threshold stays uncapped.
 */
function atMost(
  threshold: HeadroomThreshold,
  bound: HeadroomThreshold
): HeadroomThreshold {
  return {
    fraction: Math.min(threshold.fraction, bound.fraction),
    cap:
      threshold.cap === Infinity
        ? Infinity
        : Math.min(threshold.cap, bound.cap),
  }
}

/**
 * Bytes of headroom below which `threshold` is reached under `limit`. When
 * `holding`, leaving needs 5 more points: `fraction + 0.05` of the limit, or
 * the capped threshold scaled proportionally when the cap applies.
 */
function headroomBound(
  { fraction, cap }: HeadroomThreshold,
  limit: number,
  holding: boolean
): number {
  const slack = holding ? 0.05 : 0
  return fraction * limit <= cap
    ? (fraction + slack) * limit
    : (cap * (fraction + slack)) / fraction
}

/**
 * Turns samples into a pressure level. Pressure is the worse of two signals:
 * - Headroom, for each limit the build is bound by (physical memory and each
 *   cgroup level): less than min(15% of the limit, 2 GiB) available is
 *   moderate, less than min(5%, 1 GiB) is critical. The caps keep a large
 *   machine from adapting the build with many GiB still free. The fractions can be
 *   overridden with `__NEXT_PRIVATE_MEMORY_PRESSURE_MODERATE` /
 *   `_CRITICAL`; an overridden fraction isn't capped.
 * - Stalls (Linux pressure stall information): some tasks stalled on memory
 *   for 10% of the last 10 seconds is moderate, all tasks stalled for 10% is
 *   critical.
 *
 * Stalls alone aren't enough: without swap, a cgroup's `memory.max` can be
 * hit (and a worker OOM-killed) before tasks stall noticeably, so headroom is
 * needed as an early signal.
 *
 * A level is left only once the signals are comfortably below its threshold
 * again, so the level doesn't flap around a threshold: headroom must be
 * 5 points above the threshold's fraction (scaled proportionally when the
 * cap applies), and stalls at half their threshold.
 */
export class MemoryPressureTracker {
  private level: MemoryPressureLevel = 'none'
  private readonly moderate = readHeadroomThreshold(
    '__NEXT_PRIVATE_MEMORY_PRESSURE_MODERATE',
    0.15,
    2 * GiB
  )
  private readonly critical = atMost(
    readHeadroomThreshold('__NEXT_PRIVATE_MEMORY_PRESSURE_CRITICAL', 0.05, GiB),
    this.moderate
  )
  private readonly stallThreshold = 10

  get current(): MemoryPressureLevel {
    return this.level
  }

  /**
   * Take a sample, update the level, and return it. Without a sample (see
   * `readMemorySample`) pressure is unknown, so the level drops to `none`
   * rather than acting on a stale one.
   */
  update(
    sample: MemorySample | undefined = readMemorySample()
  ): MemoryPressureLevel {
    if (!sample) {
      if (this.level !== 'none') {
        debug('memory pressure %s -> none (no sample)', this.level)
        this.level = 'none'
      }
      return this.level
    }

    const rank = (level: MemoryPressureLevel) =>
      level === 'critical' ? 2 : level === 'moderate' ? 1 : 0
    const holding = (level: MemoryPressureLevel) =>
      rank(this.level) >= rank(level)
    const stallLimit = (level: MemoryPressureLevel) =>
      holding(level) ? this.stallThreshold / 2 : this.stallThreshold
    const lowHeadroom = (
      level: MemoryPressureLevel,
      threshold: HeadroomThreshold
    ) =>
      sample.headroom.some(
        ({ available, limit }) =>
          available < headroomBound(threshold, limit, holding(level))
      )

    const { stallSome = 0, stallFull = 0 } = sample
    let next: MemoryPressureLevel = 'none'
    if (
      lowHeadroom('critical', this.critical) ||
      stallFull >= stallLimit('critical')
    ) {
      next = 'critical'
    } else if (
      lowHeadroom('moderate', this.moderate) ||
      stallSome >= stallLimit('moderate')
    ) {
      next = 'moderate'
    }

    if (next !== this.level) {
      debug(
        'memory pressure %s -> %s (%d% available, stalls some=%s full=%s)',
        this.level,
        next,
        Math.round(sample.availableFraction * 100),
        sample.stallSome ?? 'n/a',
        sample.stallFull ?? 'n/a'
      )
      this.level = next
    }
    return next
  }
}

/**
 * Under memory pressure, wait until `pending` settles or the pressure goes
 * away, whichever comes first. Use it to hold off starting memory-hungry work
 * while other work is still releasing memory. Returns immediately when there
 * is no pressure (or memory can't be sampled). `onWait` is called once if it
 * does have to wait.
 */
export async function waitWhileUnderMemoryPressure(
  pending: Promise<unknown>,
  onWait?: () => void,
  { intervalMs = 250 }: { intervalMs?: number } = {}
): Promise<void> {
  const tracker = new MemoryPressureTracker()
  if (tracker.update() === 'none') return

  let settled = false
  const done = pending.then(
    () => {
      settled = true
    },
    () => {
      settled = true
    }
  )
  // Give work that's about to finish a moment before reporting a wait.
  await Promise.race([done, new Promise((r) => setTimeout(r, 0))])
  if (settled) return

  onWait?.()
  let timer: ReturnType<typeof setInterval> | undefined
  await Promise.race([
    done,
    new Promise<void>((resolve) => {
      timer = setInterval(() => {
        if (tracker.update() === 'none') resolve()
      }, intervalMs)
    }),
  ])
  clearInterval(timer)
}
