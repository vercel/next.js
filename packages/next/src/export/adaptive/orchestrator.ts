/**
 * Parent-side scheduler for adaptive static generation.
 *
 * Pages wait in a route-affine queue (see `route-queue.ts`): each worker
 * claims a route and works through it in order, and helps with other routes
 * from their end only when every remaining route is owned. Each worker slot
 * has at most one step call
 * in flight (the pool runs one call per worker at a time). A step hands the
 * worker a chunk of pages and returns as soon as the worker could take more,
 * while earlier pages keep rendering, so a worker never drains to zero
 * between chunks. Workers report live metrics with every step result; the
 * orchestrator uses them to size the next chunk, to prefer workers with
 * headroom and to keep total worker memory under the machine budget. Pages
 * lost in a worker crash are retried one at a time. When a worker was killed
 * from outside the pool, possibly by the OOM killer, the orchestrator also
 * waits for memory to recover (`onWorkerKilled`) and runs fewer workers for a
 * while.
 *
 * The worker calls and resource measurements are injected so the scheduler
 * can be tested with fake workers.
 */
import type { ExportPagesResult, ExportPathEntry } from '../types'
import { formatLoggedExportPath } from '../utils'
import type { StaticGenerationPhase } from '../static-generation-profile'
import { WorkerExitError, isExternalWorkerKill } from '../../lib/worker'
import type {
  AdaptiveSessionInput,
  AdaptiveStepInput,
  AdaptiveStepResult,
  AdaptiveTaskInput,
  AdaptiveWorkerStatus,
  AdaptiveWorkerMemory,
} from './types'
import { RouteQueue } from './route-queue'

type Task = {
  id: number
  /** The page (route) this path belongs to. */
  route: string
  exportPath: ExportPathEntry
  crashes: number
  isolate: boolean
  placement: string
  /** Handed out by the route queue and not yet completed or returned. */
  fromRouteQueue: boolean
}

type InitialWorkerMemory =
  | Pick<AdaptiveWorkerMemory, 'allocated' | 'rss'>
  | { reserved: number }

type Slot = {
  index: number
  busy: boolean
  /** A cancel step was sent after the build failed. */
  cancelled: boolean
  sessionReady: boolean
  workerId: string | undefined
  status: AdaptiveWorkerStatus | undefined
  initialMemory: InitialWorkerMemory | undefined
  consecutiveErrors: number
  recentWorkerExits: number[]
}

export type AdaptiveOrchestratorOptions = {
  exportPaths: ExportPathEntry[]
  phase: StaticGenerationPhase
  sessionId: string
  session: AdaptiveSessionInput
  renderResumeDataCachesByPage?: Record<string, string>
  getPageKey: (exportPath: ExportPathEntry) => string
  /** Worker slots to schedule pages on. */
  numSlots: number
  chunkSize: number
  /** User cap for pages in flight per worker, if configured. */
  maxConcurrency: number | undefined
  /** Memory available to the whole build (container limit or total RAM). */
  machineMemoryLimit: number
  memory: {
    /** Accounted memory for workers already alive before the first dispatch. */
    initialWorkers?: ReadonlyMap<number, InitialWorkerMemory>
    /** Parent RSS in process mode; whole-process RSS in thread mode. */
    getRss: () => number
    /** Allocations retained by pool workers outside this phase's slots. */
    getIdleAllocated?: () => number
    /** RSS of those idle processes; excluded in worker thread mode. */
    getIdleRss?: () => number
    /** Reserved bytes for idle workers whose probe returned no sample. */
    idleReservedMemory?: number
  } & (
    | { mode: 'processes' }
    | {
        mode: 'threads'
        /** Parent isolate's JS heap and external allocations, excluding workers. */
        getParentAllocated: () => number
      }
  )
  callStep: (
    slot: number,
    input: AdaptiveStepInput
  ) => Promise<AdaptiveStepResult>
  /** Times a page may be retried after crashing a worker. */
  maxCrashRetries?: number
  /**
   * Called when a worker was killed from outside the pool, possibly by the
   * OOM killer, before its pages are retried. No new pages are handed out
   * until it settles, and fewer slots run for a while afterwards. Resolves to
   * false when the build should give up instead. Without it, such a kill is
   * retried like any other crash.
   */
  onWorkerKilled?: () => Promise<boolean>
  log?: (message: string) => void
  /** Clock for how long memory stays high; defaults to `Date.now`. */
  now?: () => number
}

/** Share of the machine memory the workers may use together. */
const MACHINE_BUDGET_SHARE = 0.85
const MACHINE_HIGH_WATER = 0.9
const MACHINE_LOW_WATER = 0.8
/** Share of the machine memory that worker RSS may reach in total. */
const MACHINE_RAW_SHARE = 0.95
const MAX_CONSECUTIVE_STEP_ERRORS = 5
const MAX_WORKER_EXITS_PER_MINUTE = 10
/**
 * After a worker was killed from outside the pool, one slot fewer runs; each
 * time this long passes without another such kill, one slot is restored.
 */
const KILLED_WORKER_COOLDOWN_MS = 60_000
/** Warn about RSS near the machine limit once it stays there this long. */
const RSS_WARNING_AFTER_MS = 5000
const MEMORY_HINT =
  "To avoid this, lower `experimental.staticGenerationMaxConcurrency` or `experimental.cpus`, use a build machine with more RAM, or raise the build container's memory limit."

function formatMemory(bytes: number): string {
  const mb = Math.max(0, bytes) / (1024 * 1024)
  return mb >= 1024 ? `${(mb / 1024).toFixed(1)} GB` : `${Math.round(mb)} MB`
}

export class StaticGenerationCrashError extends Error {
  code = 'NEXT_STATIC_GENERATION_WORKER_CRASH'
}

export function runAdaptiveStaticGeneration(
  options: AdaptiveOrchestratorOptions
): Promise<ExportPagesResult> {
  const {
    exportPaths,
    phase,
    sessionId,
    session,
    renderResumeDataCachesByPage,
    getPageKey,
    chunkSize,
    maxConcurrency,
    machineMemoryLimit,
    memory,
    callStep,
    maxCrashRetries = 2,
    onWorkerKilled,
    log = () => {},
    now = Date.now,
  } = options

  const results: Array<ExportPagesResult[number] | undefined> = new Array(
    exportPaths.length
  )
  let remaining = exportPaths.length
  const allTasks: Task[] = exportPaths.map((exportPath, id) => ({
    id,
    route: exportPath.page,
    exportPath,
    crashes: 0,
    isolate: false,
    placement: 'queue',
    fromRouteQueue: false,
  }))
  const routeQueue = new RouteQueue<Task>(allTasks)
  /** Pages retried after a crash; each runs alone. */
  const retryQueue: Task[] = []
  const pendingCount = () => routeQueue.size + retryQueue.length
  /** Accepted, unfinished pages by worker id. */
  const outstanding = new Map<string, Set<number>>()

  const numSlots = Math.max(1, options.numSlots)
  const slots: Slot[] = Array.from({ length: numSlots }, (_, index) => ({
    index,
    busy: false,
    cancelled: false,
    sessionReady: false,
    workerId: undefined,
    status: undefined,
    initialMemory: memory.initialWorkers?.get(index),
    consecutiveErrors: 0,
    recentWorkerExits: [],
  }))

  /** Allocated worker memory is over the machine budget (with hysteresis). */
  let machineSaturated = false
  /** Only slots below this index take new pages (see `onWorkerKilled`). */
  let activeSlotLimit = numSlots
  /** When a worker was last killed, or a slot last restored after that. */
  let slotLimitChangedAt = 0
  /** `onWorkerKilled` calls that haven't settled yet. */
  let pendingKillRecoveries = 0
  /** Each memory warning is logged at most once per run (phase). */
  let warnedBudget = false
  let warnedRss = false
  let rssHighSince: number | undefined

  return new Promise<ExportPagesResult>((resolve, reject) => {
    let settled = false
    let failed = false

    /**
     * After the build failed, tell a worker to drop the pages it accepted but
     * hasn't started, so it stops rendering and writing them. A slot with a
     * step in flight is cancelled once that step returns, since a worker
     * runs one call at a time; steps return within `MAX_STEP_WAIT_MS`.
     */
    const cancelSlot = (slot: Slot) => {
      if (slot.cancelled || slot.busy || !slot.workerId) return
      slot.cancelled = true
      callStep(slot.index, {
        sessionId,
        slot: slot.index,
        phase,
        submit: [],
        wait: 'drained',
        limits: { maxConcurrency, rssLimit: undefined },
        cancel: true,
      }).catch(() => {
        // The worker is gone or the pool was ended; nothing left to stop.
      })
    }

    const fail = (err: unknown) => {
      if (settled) return
      settled = true
      failed = true
      reject(err)
      for (const slot of slots) cancelSlot(slot)
    }

    if (remaining === 0) {
      settled = true
      resolve([])
      return
    }

    const outstandingFor = (workerId: string | undefined) =>
      workerId ? (outstanding.get(workerId)?.size ?? 0) : 0

    const idleAllocated = () => memory.getIdleAllocated?.() ?? 0
    const idleReserved = memory.idleReservedMemory ?? 0

    const getWorkerMemory = () => {
      let allocated = idleAllocated()
      let rss = memory.getIdleRss?.() ?? 0
      let reserved = idleReserved
      for (const { status, initialMemory } of slots) {
        if (status) {
          allocated += status.rss
          rss += status.rawRss
        } else if (initialMemory) {
          if ('reserved' in initialMemory) {
            reserved += initialMemory.reserved
          } else {
            allocated += initialMemory.allocated
            rss += initialMemory.rss
          }
        }
      }
      return { allocated, rss, reserved }
    }

    // Thread heaps are already included in process RSS. Use the parent
    // isolate's allocations for the live budget; shared process RSS still
    // guards native allocations and other threads at the machine limit.
    const getParentUsage = () =>
      memory.mode === 'threads' ? memory.getParentAllocated() : memory.getRss()

    const workerBudget = () => {
      const budget =
        machineMemoryLimit * MACHINE_BUDGET_SHARE -
        getParentUsage() -
        idleAllocated() -
        idleReserved
      return Math.max(0, budget) / slots.length
    }

    /** Puts a handed-out page back: into its route, or to the retry queue. */
    const requeue = (task: Task, placement: string) => {
      task.placement = placement
      if (task.isolate) {
        task.fromRouteQueue = false
        // Retried pages go first so they don't become the tail.
        retryQueue.unshift(task)
      } else if (task.fromRouteQueue) {
        task.fromRouteQueue = false
        routeQueue.giveBack([task])
      } else {
        retryQueue.unshift(task)
      }
    }

    const loseWorker = (workerId: string, reason: string) => {
      const lost = outstanding.get(workerId)
      outstanding.delete(workerId)
      if (!lost || lost.size === 0) return
      const pages: string[] = []
      for (const id of lost) {
        const task = allTasks[id]
        task.crashes++
        task.isolate = true
        pages.push(task.exportPath.path)
        if (task.crashes > maxCrashRetries) {
          fail(
            new StaticGenerationCrashError(
              `Static generation failed: rendering "${formatLoggedExportPath(task.exportPath.path)}" crashed the build worker ${task.crashes} times.`
            )
          )
          return
        }
        requeue(task, `retry-after-${reason}`)
      }
      log(
        `Retrying ${pages.length} page(s) from a ${reason} build worker one at a time: ${pages.slice(0, 5).map(formatLoggedExportPath).join(', ')}${pages.length > 5 ? ', ...' : ''}`
      )
    }

    const takeChunk = (slot: Slot): Task[] => {
      // A page retried after a crash runs alone.
      if (retryQueue.length > 0) {
        return outstandingFor(slot.workerId) === 0 ? [retryQueue.shift()!] : []
      }
      if (routeQueue.size === 0) return []
      // Over the machine's memory budget, an idle worker gets one page so the
      // build keeps making progress without adding much memory.
      const capacity = machineSaturated
        ? 1
        : slot.status
          ? slot.status.capacity
          : chunkSize
      const count = Math.max(1, Math.min(chunkSize, capacity))
      // Pack short routes into one call while there's ample work. Near the
      // tail, leave the next route for whichever worker frees up first.
      const chunk: Task[] = []
      do {
        const { tasks, placement } = routeQueue.take(
          slot.index,
          count - chunk.length
        )
        for (const task of tasks) {
          task.fromRouteQueue = true
          // Keep both the refusal and the new placement in the profile.
          task.placement = task.placement.startsWith('refused-by-')
            ? `${task.placement};${placement}`
            : placement
          chunk.push(task)
        }
      } while (chunk.length < count && routeQueue.size > numSlots * chunkSize)
      return chunk
    }

    const slotScore = (slot: Slot) => {
      // Prefer the most memory headroom, then the fewest pages in flight.
      const headroom = slot.status ? 1 - slot.status.memoryUsage : 1
      const inFlight = slot.status
        ? slot.status.running + slot.status.queued
        : 0
      return headroom * 1000 - inFlight
    }

    const send = (
      slot: Slot,
      submit: Task[],
      step: Partial<AdaptiveStepInput>
    ) => {
      slot.busy = true
      const input: AdaptiveStepInput = {
        sessionId,
        slot: slot.index,
        phase,
        session: slot.sessionReady ? undefined : session,
        submit: submit.map((task): AdaptiveTaskInput => {
          const pageKey = getPageKey(task.exportPath)
          return {
            id: task.id,
            exportPath: task.exportPath,
            renderResumeDataCache: renderResumeDataCachesByPage?.[pageKey],
            isolate: task.isolate || undefined,
            placement: task.placement,
          }
        }),
        wait: step.wait ?? 'capacity',
        limits: { maxConcurrency, rssLimit: workerBudget() },
      }
      callStep(slot.index, input).then(
        (result) => onResult(slot, submit, result),
        (err) => onError(slot, submit, err)
      )
    }

    const onResult = (
      slot: Slot,
      submitted: Task[],
      result: AdaptiveStepResult
    ) => {
      if (settled) {
        slot.busy = false
        if (failed) {
          slot.workerId = result.workerId
          cancelSlot(slot)
        }
        return
      }
      slot.busy = false
      slot.consecutiveErrors = 0

      if (slot.workerId && result.workerId !== slot.workerId) {
        // The worker behind this slot was replaced since its last step.
        loseWorker(slot.workerId, 'restarted')
      }
      slot.workerId = result.workerId
      slot.status = result.status
      slot.initialMemory = undefined

      if (result.needsSession) {
        slot.sessionReady = false
        for (let i = submitted.length - 1; i >= 0; i--) {
          requeue(submitted[i], submitted[i].placement)
        }
      } else {
        slot.sessionReady = true
        const refused = new Set(result.refused)
        let workerOutstanding = outstanding.get(result.workerId)
        if (!workerOutstanding) {
          workerOutstanding = new Set()
          outstanding.set(result.workerId, workerOutstanding)
        }
        for (let i = submitted.length - 1; i >= 0; i--) {
          const task = submitted[i]
          if (refused.has(task.id)) {
            requeue(task, `refused-by-${result.workerId}`)
          } else {
            workerOutstanding.add(task.id)
          }
        }
        for (const { id, ...pageResult } of result.results) {
          workerOutstanding.delete(id)
          if (results[id] !== undefined) continue
          results[id] = pageResult
          const task = allTasks[id]
          if (task?.fromRouteQueue) {
            task.fromRouteQueue = false
            routeQueue.complete(task, pageResult.result?.duration)
          }
          remaining--
        }
      }

      pump()
    }

    const onError = (slot: Slot, submitted: Task[], err: unknown) => {
      if (settled) {
        slot.busy = false
        // A worker that threw has stopped its own session; one that
        // restarted has nothing left to cancel.
        return
      }
      slot.busy = false
      slot.sessionReady = false

      if (!(err instanceof WorkerExitError)) {
        // An unexpected error from the page export itself fails the build,
        // like it does without the adaptive scheduler.
        fail(err)
        return
      }

      // POSIX reports a killed child by signal. On Windows, exit code 1 can
      // mean either a kill or an uncaught exception. Allow bounded retries
      // in both cases so killed workers can be recovered. Node reports a
      // terminated worker thread by exit code as well.
      const recoverable =
        memory.mode === 'threads' ||
        (err.signal !== null && err.signal !== 'SIGINT') ||
        (process.platform === 'win32' && err.code === 1)
      if (!recoverable) {
        fail(err)
        return
      }

      log(err.message)
      const exitedAt = now()
      slot.recentWorkerExits = slot.recentWorkerExits.filter(
        (previous) => exitedAt - previous < 60_000
      )
      slot.recentWorkerExits.push(exitedAt)
      slot.consecutiveErrors++
      if (
        slot.consecutiveErrors > MAX_CONSECUTIVE_STEP_ERRORS ||
        slot.recentWorkerExits.length > MAX_WORKER_EXITS_PER_MINUTE
      ) {
        fail(err)
        return
      }

      // The worker restarted. Whatever it had accepted is gone, and so are
      // the pages in this step, which it may or may not have accepted.
      if (slot.workerId) {
        const lost = outstanding.get(slot.workerId) ?? new Set<number>()
        for (const task of submitted) lost.add(task.id)
        outstanding.set(slot.workerId, lost)
        loseWorker(slot.workerId, 'crashed')
      } else {
        for (const task of submitted) {
          task.crashes++
          task.isolate = true
          if (task.crashes > maxCrashRetries) {
            fail(
              new StaticGenerationCrashError(
                `Static generation failed: rendering "${formatLoggedExportPath(task.exportPath.path)}" crashed the build worker ${task.crashes} times.`
              )
            )
            return
          }
          requeue(task, 'retry-after-crashed')
        }
      }
      slot.workerId = undefined
      slot.status = undefined
      slot.initialMemory = undefined

      if (onWorkerKilled && isExternalWorkerKill(err)) {
        // Possibly the OOM killer. Let memory recover before handing out
        // more pages, and run fewer workers for a while.
        activeSlotLimit = Math.max(1, activeSlotLimit - 1)
        slotLimitChangedAt = now()
        pendingKillRecoveries++
        onWorkerKilled().then(
          (recovered) => {
            pendingKillRecoveries--
            if (!recovered) {
              fail(
                new StaticGenerationCrashError(
                  `Static generation failed: build workers kept getting killed from outside the build, possibly for running out of memory. ${MEMORY_HINT}`
                )
              )
              return
            }
            pump()
          },
          (recoveryError) => {
            pendingKillRecoveries--
            fail(recoveryError)
          }
        )
        return
      }
      pump()
    }

    /**
     * Says once when the machine's memory starts slowing generation down, so
     * a slow build has a visible reason. The checks run on every step result,
     * so each warning is logged at most once per run.
     */
    const warnAboutMemory = (
      budget: number,
      allocated: number,
      resident: number,
      residentLimit: number
    ) => {
      const measuredBudgetPressure =
        allocated / Math.max(1, budget) >= MACHINE_HIGH_WATER
      if (measuredBudgetPressure && !warnedBudget) {
        warnedBudget = true
        log(
          `Static generation reached its memory limit: build workers are using ${formatMemory(allocated)} of their ${formatMemory(budget)} budget (${formatMemory(machineMemoryLimit)} available to the build). Each worker now renders one page at a time until memory frees up. ${MEMORY_HINT}`
        )
      }
      if (resident < Math.max(1, residentLimit)) {
        rssHighSince = undefined
        return
      }
      rssHighSince ??= now()
      // While over the budget above, that warning already explains it.
      if (
        warnedRss ||
        measuredBudgetPressure ||
        now() - rssHighSince < RSS_WARNING_AFTER_MS
      ) {
        return
      }
      warnedRss = true
      log(
        `Static generation is close to the machine's memory limit: build processes hold ${formatMemory(resident)} of the ${formatMemory(residentLimit)} they may use (${formatMemory(machineMemoryLimit)} available to the build). Workers finish their current pages before taking more, which slows generation down. ${MEMORY_HINT}`
      )
    }

    const pump = () => {
      if (settled) return
      if (remaining === 0) {
        settled = true
        resolve(results as ExportPagesResult)
        return
      }

      if (
        activeSlotLimit < numSlots &&
        pendingKillRecoveries === 0 &&
        now() - slotLimitChangedAt >= KILLED_WORKER_COOLDOWN_MS
      ) {
        activeSlotLimit++
        slotLimitChangedAt = now()
      }

      // Machine-wide memory budget. Allocated memory drives the hysteresis
      // and limits idle workers to one page while it is over budget.
      const { allocated, rss, reserved } = getWorkerMemory()
      const parentUsage = getParentUsage()
      const budget = machineMemoryLimit * MACHINE_BUDGET_SHARE - parentUsage
      const usage = (allocated + reserved) / Math.max(1, budget)
      if (usage >= MACHINE_HIGH_WATER) machineSaturated = true
      else if (usage <= MACHINE_LOW_WATER) machineSaturated = false
      // RSS rarely shrinks after a burst, and memory a process already holds
      // can be reused, so RSS doesn't latch the allocation hysteresis above.
      // Near the machine limit it only stops workers from prefetching: each
      // drains the pages it has before it gets the next chunk.
      const sharedRss = memory.mode === 'threads'
      const resident = sharedRss ? memory.getRss() : rss
      const residentLimit =
        machineMemoryLimit * MACHINE_RAW_SHARE - (sharedRss ? 0 : parentUsage)
      const accountedRss = resident + (sharedRss ? 0 : reserved)
      const holdBackBusy =
        machineSaturated || accountedRss >= Math.max(1, residentLimit)
      warnAboutMemory(budget, allocated, resident, residentLimit)

      const idle = slots
        .filter((slot) => !slot.busy)
        .sort((a, b) => slotScore(b) - slotScore(a))

      for (const slot of idle) {
        const pending = outstandingFor(slot.workerId)

        // Pages retried after a crash run alone, on a worker with nothing in
        // flight.
        const headIsolated = retryQueue.length > 0
        // Over the machine budget, only idle workers take new pages. A
        // saturated worker, or one with no capacity left, would refuse them
        // right away; wait for it to free up instead.
        const noCapacity =
          slot.status !== undefined && slot.status.capacity <= 0
        // While recovering from a killed worker, and on slots paused after
        // one, workers only finish the pages they have.
        const paused =
          pendingKillRecoveries > 0 || slot.index >= activeSlotLimit
        const holdBack =
          paused ||
          (pending > 0 &&
            (holdBackBusy ||
              slot.status?.saturated === true ||
              headIsolated ||
              noCapacity))
        const chunk = pendingCount() > 0 && !holdBack ? takeChunk(slot) : []

        if (chunk.length > 0) {
          send(slot, chunk, { wait: 'capacity' })
        } else if (pending > 0) {
          // Waiting for capacity only helps if we could then send pages.
          const wait =
            pendingCount() > 0 && !holdBackBusy && !headIsolated && !paused
              ? 'capacity'
              : 'drained'
          send(slot, [], { wait })
        }
      }

      if (
        !slots.some((slot) => slot.busy) &&
        remaining > 0 &&
        pendingKillRecoveries === 0
      ) {
        fail(
          new Error(
            `Invariant: adaptive static generation stalled with ${remaining} page(s) left and ${pendingCount()} queued`
          )
        )
      }
    }

    pump()
  })
}
