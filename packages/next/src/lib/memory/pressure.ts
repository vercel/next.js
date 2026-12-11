import fs from 'fs'
import os from 'os'
// Only used for Linux `/proc` and `/sys/fs/cgroup` paths.
import { posix as path } from 'path'
import v8 from 'v8'
import { runInNewContext } from 'vm'
import createDebug from 'next/dist/compiled/debug'

const debug = createDebug('next:memory-pressure')

/**
 * How much memory the system has left, from least to most urgent:
 * - `none`: nothing to do.
 * - `moderate`: trade some speed for memory where it's cheap, e.g. collect
 *   garbage between batches of work, or don't start new memory-hungry work
 *   until other work has released its memory.
 * - `critical`: also collect garbage right away. Re-sent periodically while
 *   the pressure lasts.
 */
export type MemoryPressureLevel = 'none' | 'moderate' | 'critical'

export interface MemoryPressureNotification {
  type: 'memory-pressure'
  level: MemoryPressureLevel
}

export function isMemoryPressureNotification(
  value: unknown
): value is MemoryPressureNotification {
  return (
    typeof value === 'object' &&
    value !== null &&
    (value as { type?: unknown }).type === 'memory-pressure'
  )
}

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

function readFile(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf8')
  } catch {
    return undefined
  }
}

function readNumber(file: string): number | undefined {
  const value = Number(readFile(file)?.trim())
  return Number.isFinite(value) ? value : undefined
}

function readKey(contents: string | undefined, key: string): number {
  const match = contents?.match(new RegExp(`^${key}:?\\s+(\\d+)`, 'm'))
  return match ? Number(match[1]) : 0
}

const CGROUP_V2_ROOT = '/sys/fs/cgroup'
const CGROUP_V1_MEMORY_ROOT = '/sys/fs/cgroup/memory'

interface MemoryCgroup {
  version: 1 | 2
  /** The cgroup's directory, under the controller's mount point. */
  dir: string
}

/**
 * The memory cgroup this process belongs to, if any.
 *
 * `/proc/self/cgroup` has one `<id>:<controllers>:<path>` line per hierarchy.
 * A cgroup v1 `memory` controller takes precedence: on hybrid hosts the
 * unified (`0::`) hierarchy then has no memory controller. The path is
 * relative to the hierarchy's root, which is where it's mounted unless the
 * process is in a container without its own cgroup namespace; then the path
 * doesn't exist under the mount point and we use the mount point itself (the
 * container's cgroup).
 */
function getMemoryCgroup(): MemoryCgroup | undefined {
  const lines = readFile('/proc/self/cgroup')?.split('\n') ?? []
  const cgroupDir = (root: string, line: string) =>
    path.resolve(root, '.' + line.split(':').slice(2).join(':'))

  const v1 = lines.find((line) =>
    line.split(':')[1]?.split(',').includes('memory')
  )
  if (v1) {
    const candidates = [
      cgroupDir(CGROUP_V1_MEMORY_ROOT, v1),
      CGROUP_V1_MEMORY_ROOT,
    ]
    const dir = candidates.find(
      (d) => readFile(path.join(d, 'memory.usage_in_bytes')) !== undefined
    )
    return dir ? { version: 1, dir } : undefined
  }

  const v2 = lines.find((line) => line.startsWith('0::'))
  if (v2) {
    const candidates = [cgroupDir(CGROUP_V2_ROOT, v2)]
    if (candidates[0] !== CGROUP_V2_ROOT) candidates.push(CGROUP_V2_ROOT)
    // The root cgroup has no `memory.current`, but its `memory.pressure` is
    // still useful, so fall back to it either way.
    const dir =
      candidates.find(
        (d) => readFile(path.join(d, 'memory.current')) !== undefined
      ) ?? candidates[candidates.length - 1]
    return { version: 2, dir }
  }
  return undefined
}

/**
 * Memory left under each cgroup limit that is below physical memory: the
 * process's own cgroup and its ancestors, since any of them can trigger an
 * OOM kill. Usage counts reclaimable page cache, so subtract inactive file
 * pages, the same "working set" container tooling uses. (Node.js'
 * `availableMemory()` doesn't, so it overstates pressure on cache-heavy
 * workloads such as a build writing its output.)
 *
 * Ancestors are read up to the controller's mount point. With cgroup v1 an
 * ancestor can be outside the container's view; `hierarchical_memory_limit`
 * still bounds the own cgroup's usage then.
 */
function readCgroupHeadroom(
  cgroup: MemoryCgroup | undefined,
  totalMemory: number
): MemoryHeadroom[] {
  if (!cgroup) return []
  const headroom: MemoryHeadroom[] = []
  const consider = (
    limit: number | undefined,
    usage: number | undefined,
    inactiveFile: number
  ) => {
    if (
      limit === undefined ||
      usage === undefined ||
      limit <= 0 ||
      limit >= totalMemory
    ) {
      return
    }
    const available = Math.max(0, limit - Math.max(0, usage - inactiveFile))
    headroom.push({ limit, available })
  }

  const v1 = cgroup.version === 1
  const root = v1 ? CGROUP_V1_MEMORY_ROOT : CGROUP_V2_ROOT
  for (let dir = cgroup.dir; dir.startsWith(root); dir = path.dirname(dir)) {
    const stat = readFile(path.join(dir, 'memory.stat'))
    const usage = readNumber(
      path.join(dir, v1 ? 'memory.usage_in_bytes' : 'memory.current')
    )
    const inactiveFile = readKey(
      stat,
      v1 ? 'total_inactive_file' : 'inactive_file'
    )
    consider(
      // `max` (cgroup v2) parses as undefined.
      readNumber(path.join(dir, v1 ? 'memory.limit_in_bytes' : 'memory.max')),
      usage,
      inactiveFile
    )
    if (v1 && dir === cgroup.dir) {
      consider(
        readKey(stat, 'hierarchical_memory_limit') || undefined,
        usage,
        inactiveFile
      )
    }
    if (dir === root) break
  }
  return headroom
}

/** Parse `avg10` of the `some` and `full` lines of a PSI file. */
function readPressureStall(
  file: string
): { some: number; full: number } | undefined {
  const contents = readFile(file)
  if (!contents) return undefined
  const avg10 = (kind: string) => {
    const match = contents.match(new RegExp(`^${kind} avg10=([\\d.]+)`, 'm'))
    return match ? Number(match[1]) : 0
  }
  return { some: avg10('some'), full: avg10('full') }
}

function smallestFraction(headroom: MemoryHeadroom[]): number {
  return Math.min(
    1,
    ...headroom.map(({ available, limit }) => Math.min(1, available / limit))
  )
}

/** Sample how much memory is left and, on Linux, how much tasks stall on it. */
export function readMemorySample(): MemorySample {
  const total = os.totalmem()
  if (process.platform !== 'linux') {
    // `availableMemory()` was added in Node.js 20.13.
    const available =
      typeof process.availableMemory === 'function'
        ? process.availableMemory()
        : os.freemem()
    const headroom = [{ available, limit: total }]
    return { availableFraction: smallestFraction(headroom), headroom }
  }

  // MemAvailable already excludes reclaimable page cache.
  const memAvailable =
    readKey(readFile('/proc/meminfo'), 'MemAvailable') * 1024 || os.freemem()
  const memoryCgroup = getMemoryCgroup()
  // Each level is compared with its own limit, and host memory caps what
  // a cgroup can still use under its limit.
  const headroom: MemoryHeadroom[] = [
    { available: memAvailable, limit: total },
    ...readCgroupHeadroom(memoryCgroup, total).map(({ available, limit }) => ({
      available: Math.min(memAvailable, available),
      limit,
    })),
  ]

  // System-wide PSI. Inside a container this may describe the whole host, so
  // prefer the cgroup's own (cgroup v2 only) when there is one; on Vercel's
  // build machines (one VM per build) the two are the same.
  const stall =
    (memoryCgroup?.version === 2 &&
      readPressureStall(path.join(memoryCgroup.dir, 'memory.pressure'))) ||
    readPressureStall('/proc/pressure/memory')

  return {
    availableFraction: smallestFraction(headroom),
    headroom,
    stallSome: stall?.some,
    stallFull: stall?.full,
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
 * Whether memory pressure is tracked at all. Off by default on macOS: before
 * Node.js 24, `availableMemory()` there counts only free pages (not
 * reclaimable cache), so it would report constant pressure. Setting a
 * threshold turns it on.
 */
export function isMemoryPressureTrackingEnabled(): boolean {
  return (
    process.platform !== 'darwin' ||
    !!process.env.__NEXT_PRIVATE_MEMORY_PRESSURE_MODERATE ||
    !!process.env.__NEXT_PRIVATE_MEMORY_PRESSURE_CRITICAL
  )
}

/**
 * Turns samples into a pressure level. Pressure is the worse of two signals:
 * - Headroom, for each limit the build is bound by (physical memory and each
 *   cgroup level): less than min(15% of the limit, 2 GiB) available is
 *   moderate, less than min(5%, 1 GiB) is critical. The caps keep a large
 *   machine from forcing GCs with many GiB still free. The fractions can be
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

  /** Take a sample, update the level, and return it. */
  update(sample: MemorySample = readMemorySample()): MemoryPressureLevel {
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

export interface MemoryPressureMonitorOptions {
  /** How often to sample memory. */
  intervalMs?: number
  /** How often to repeat a `critical` notification while it lasts. */
  criticalRepeatMs?: number
}

/**
 * Sample memory periodically and call `onChange` with the initial level, when
 * the level changes, and every `criticalRepeatMs` while it is critical. The
 * initial level is always reported, even `none`, so that a consumer left at a
 * level by an earlier monitor (e.g. workers reused across export phases) is
 * reset. Returns a function that stops the monitor.
 */
export function startMemoryPressureMonitor(
  onChange: (notification: MemoryPressureNotification) => void,
  {
    intervalMs = 500,
    criticalRepeatMs = 2000,
  }: MemoryPressureMonitorOptions = {}
): () => void {
  if (!isMemoryPressureTrackingEnabled()) {
    return () => {}
  }

  const tracker = new MemoryPressureTracker()
  let level: MemoryPressureLevel | undefined
  let lastCriticalNotification = 0

  const sample = () => {
    const next = tracker.update()
    const now = Date.now()
    if (
      next !== level ||
      (next === 'critical' &&
        now - lastCriticalNotification >= criticalRepeatMs)
    ) {
      level = next
      if (level === 'critical') lastCriticalNotification = now
      onChange({ type: 'memory-pressure', level })
    }
  }

  sample()
  const interval = setInterval(sample, intervalMs)
  interval.unref()
  return () => clearInterval(interval)
}

/**
 * Under memory pressure, wait until `pending` settles or the pressure goes
 * away, whichever comes first. Use it to hold off starting memory-hungry work
 * while other work is still releasing memory. Returns immediately when there
 * is no pressure. `onWait` is called once if it does have to wait.
 */
export async function waitWhileUnderMemoryPressure(
  pending: Promise<unknown>,
  onWait?: () => void,
  { intervalMs = 250 }: { intervalMs?: number } = {}
): Promise<void> {
  if (!isMemoryPressureTrackingEnabled()) return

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

let exposedGc: (() => void) | undefined

/** What `getGc` returns when `gc()` can't be obtained: does nothing. */
export const unavailableGc = (): void => {}

/**
 * Returns V8's `gc()`, or `unavailableGc` (a no-op) if it can't be obtained
 * right now.
 *
 * `gc()` exists only with `--expose-gc`. Enabling the flag at runtime exposes
 * it to contexts created afterwards, so we take it from a new context instead
 * of making it a global that user code could see.
 *
 * This can only fail with `experimental.workerThreads`: V8 flags are
 * process-wide, so another thread can turn the flag off again between our two
 * calls, and the new context then has no `gc`. The no-op isn't cached, so
 * the next call tries again.
 */
export function getGc(): () => void {
  if (exposedGc) return exposedGc
  const globalGc = (globalThis as { gc?: unknown }).gc
  if (typeof globalGc === 'function') {
    return (exposedGc = globalGc as () => void)
  }
  v8.setFlagsFromString('--expose-gc')
  try {
    const contextGc: unknown = runInNewContext(
      'typeof gc === "function" ? gc : undefined'
    )
    if (typeof contextGc === 'function') {
      return (exposedGc = contextGc as () => void)
    }
  } finally {
    v8.setFlagsFromString('--no-expose-gc')
  }
  return unavailableGc
}
