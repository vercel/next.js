import { Transform } from 'stream'
import { finished } from 'stream/promises'
import os from 'os'
import {
  formatDebugAddress,
  formatNodeOptions,
  getEffectiveDebugOptions,
  getParsedNodeOptionsWithoutInspect,
  type DebugAddress,
} from '../../server/lib/utils'
import { WorkerPool, WorkerExitError, type ExternalKill } from './worker-pool'
import { WORKER_OOM_SCORE_ADJ_ENV } from './oom-score'
import type { ForkServer } from './fork-server'

export { WorkerPool, WorkerExitError } from './worker-pool'
export { ForkServer } from './fork-server'

/**
 * Whether a worker was killed with SIGKILL by something outside the pool. That
 * is often the kernel's OOM killer, but an administrator's SIGKILL looks the
 * same, so this is a heuristic.
 */
export function isExternalWorkerKill(error: unknown): error is WorkerExitError {
  return (
    error instanceof WorkerExitError &&
    error.signal === 'SIGKILL' &&
    !error.killedByPool
  )
}

/**
 * How many worker kills may still be recovered from. Pass the same object to
 * several `Worker`s (e.g. all pools of one build) to share the budget.
 */
export interface WorkerKillBudget {
  remaining: number
  /**
   * Set once a kill found the budget used up. From then on no more work is
   * started on the `Worker`s sharing this budget.
   */
  exhausted?: boolean
}

/**
 * How to recover when a worker is killed from outside the pool (see
 * `isExternalWorkerKill`), e.g. by the OOM killer under memory pressure.
 */
export interface WorkerKillRecovery {
  /** Whether a call of `method` may be retried after its worker was killed. */
  isRecoverable: (method: string) => boolean
  /**
   * Runs once for kills that happen close together, before their calls are
   * retried, e.g. to wait until memory frees up. Until it settles, queued
   * calls wait and no workers are spawned for them. When it rejects, the calls
   * waiting to be retried fail with its error.
   */
  recover: () => Promise<void>
  /**
   * Called once for each kill that will be recovered from, with the methods
   * the killed worker was running (none while it was booting or idle).
   */
  onRecover?: (methods: string[]) => void
  /** How often one call may be retried after its worker was killed. */
  maxRetriesPerCall: number
  /** Each kill takes one from it; once it's used up, kills aren't recovered. */
  budget: WorkerKillBudget
}

/** The `Worker`s sharing each kill budget, until they shut down. */
const workersByBudget = new WeakMap<WorkerKillBudget, Set<Worker>>()

export interface WorkerOptions {
  /**
   * Human-readable name for this worker, used in error messages.
   * e.g. "Next.js build worker" produces "Next.js build worker exited with code: ..."
   */
  workerName?: string
  /**
   * Options for the worker processes/threads. Workers always inherit the
   * parent's environment and flags the way Node.js passes them to a child
   * (CLI flags as CLI flags, `NODE_OPTIONS` as `NODE_OPTIONS`), without
   * debugger flags. These are added on top.
   */
  forkOptions?: {
    /**
     * Environment variables merged into the worker environment. A
     * `NODE_OPTIONS` here replaces the inherited one (debugger flags are still
     * removed); `NODE_OPTIONS: undefined` removes it.
     */
    env?: Partial<NodeJS.ProcessEnv> | undefined
    /**
     * Extra Node.js flags appended to the worker's `execArgv`. Worker threads
     * reject V8 and per-process flags here (ERR_WORKER_INVALID_EXEC_ARGV).
     */
    execArgv?: string[]
  }
  /**
   * Spawn worker processes through this fork server instead of forking the
   * current process (see `fork-server.ts`). Passed through to WorkerPool.
   */
  forkServer?: ForkServer
  /**
   * Maximum number of workers to spawn (default: os.cpus().length - 1, minimum 1)
   */
  maxWorkers?: number
  /**
   * Maximum concurrent calls per worker (default: 1).
   * When all existing workers are at this limit a new worker is spawned
   * (up to `maxWorkers`). Tasks that arrive after all workers are at
   * capacity are placed in a FIFO queue.
   */
  concurrencyPerWorker?: number
  /**
   * Offset added to the parent's debugger port for child-process workers.
   * When set (including 0) and the parent is debugged with `--inspect` or
   * `--inspect-brk`, workers get the same flag at
   * `parentPort + 1 + debuggerPortOffset` (the command-line address wins over
   * `NODE_OPTIONS`, as in Node.js), plus the parent's `--inspect-publish-uid`.
   * Worker threads never get a debugger flag; they're debugged through the
   * parent's inspector. When `undefined`, workers do not attach a debugger.
   * (default: undefined)
   */
  debuggerPortOffset?: number
  /**
   * If true, passes `--enable-source-maps` to workers, overriding an
   * inherited `--no-enable-source-maps` (default: false)
   */
  enableSourceMaps?: boolean
  /**
   * If true, child-process workers don't inherit the parent's
   * `--max-old-space-size` (from NODE_OPTIONS or the CLI). Has no effect on
   * worker threads, which share the parent's V8 flags. (default: false)
   */
  isolatedMemory?: boolean
  /**
   * Per-worker inactivity timeout in milliseconds. Workers with in-flight
   * requests that don't report activity within this window are killed and
   * replaced individually. Passed through to WorkerPool. (default: no timeout)
   */
  timeout?: number
  /** Called when a worker reports activity (heartbeat for progress indicators) */
  onActivity?: () => void
  /** Called to abort the activity indicator (e.g. when workers write to stdout/stderr) */
  onActivityAbort?: () => void
  /** Called before retrying a method call after a WorkerExitError */
  onRestart?: (method: string, args: any[], attempts: number) => void
  /**
   * Called when a worker exits unexpectedly (crash, signal), also while it
   * has no calls running. Passed through to WorkerPool.
   */
  onWorkerExit?: (code: number | null, signal: string | null) => void
  /** Method names exported by the worker module to expose on this Worker instance */
  exposedMethods: ReadonlyArray<string>
  /** Keep stateful calls on a particular pool slot across dispatches. */
  getWorkerSlot?: (
    method: string,
    args: readonly unknown[]
  ) => number | undefined
  /** Use worker_threads instead of child_process (default: false) */
  enableWorkerThreads?: boolean
  /**
   * JSON round-trip call arguments for worker_threads. Passed through to
   * WorkerPool. (default: true)
   */
  sanitizeArgs?: boolean
  /** Number of times to retry a call that fails with WorkerExitError (default: 0) */
  maxRetries?: number
  /**
   * Recover from workers killed from outside the pool. Retries made by this
   * are counted separately from `maxRetries`.
   */
  workerKillRecovery?: WorkerKillRecovery
  /**
   * Maximum number of workers booting simultaneously.
   * Passed through to WorkerPool. (default: Math.ceil(maxWorkers / 4))
   */
  maxBootingWorkers?: number
}

interface BuildWorkerEnvOptions {
  debuggerPortOffset?: number
  enableSourceMaps?: boolean
  isolatedMemory?: boolean
  enableWorkerThreads?: boolean
  forkOptions?: { env?: Partial<NodeJS.ProcessEnv>; execArgv?: string[] }
}

/** Debugger flags (`--inspect*`, `--debug*`); workers never inherit them. */
const DEBUGGER_FLAG = /^--(debug|inspect)/
/** Debugger flags that can take their value as a separate argument. */
const DEBUGGER_FLAG_WITH_VALUE =
  /^--(inspect[-_]port|debug[-_]port|inspect[-_]publish[-_]uid)$/
const MAX_OLD_SPACE_SIZE_FLAG = /^--max[-_]old[-_]space[-_]size(=|$)/
const NO_SOURCE_MAPS_FLAG = /^--no[-_]enable[-_]source[-_]maps$/

/**
 * Remove flags from an argv array. A removed flag written as `--flag value`
 * (no `=`) also loses its value when `takesValue` says it has one. (V8 flags
 * such as `--max-old-space-size` only accept the `=` form.)
 */
function removeFlags(
  argv: readonly string[],
  shouldRemove: (arg: string) => boolean,
  takesValue: (arg: string) => boolean
): string[] {
  const result: string[] = []
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]
    if (!shouldRemove(arg)) {
      result.push(arg)
    } else if (
      !arg.includes('=') &&
      takesValue(arg) &&
      i + 1 < argv.length &&
      !argv[i + 1].startsWith('-')
    ) {
      i++
    }
  }
  return result
}

/**
 * Build the environment and flags for workers, the way Node.js itself would
 * pass them on to a child, minus what must not be inherited:
 * - The parent's CLI flags (`process.execArgv`) stay CLI flags, so they keep
 *   precedence over NODE_OPTIONS and flags NODE_OPTIONS rejects (e.g.
 *   `--prof`) keep working.
 * - NODE_OPTIONS is the one the worker would inherit (`forkOptions.env`
 *   included).
 * - Debugger flags are removed from both, and re-added on another port for
 *   child processes when `debuggerPortOffset` is set.
 * - `isolatedMemory` removes `--max-old-space-size` from both.
 * - `enableSourceMaps` overrides an inherited `--no-enable-source-maps`.
 * - Propagates color support (mirroring picocolors' heuristic).
 *
 * `inheritedExecArgv` is the part of `execArgv` inherited from the parent; the
 * rest was requested by the options. WorkerPool uses it to decide which flags
 * rejected by a worker thread can be dropped (see `_createThread`).
 */
function buildWorkerEnv(options: BuildWorkerEnvOptions): {
  env: Record<string, string | undefined>
  execArgv: string[]
  inheritedExecArgv: string[]
} {
  const {
    debuggerPortOffset,
    enableSourceMaps,
    isolatedMemory,
    enableWorkerThreads,
    forkOptions,
  } = options

  const env: Record<string, string | undefined> = {
    ...process.env,
    // Only a pool that asks for it (with '1') opts its workers into the OOM
    // killer bias (see `oom-score.ts`); never inherit it from the parent's
    // environment. An explicit '0' rather than undefined, which worker threads
    // would turn into 'undefined'.
    [WORKER_OOM_SCORE_ADJ_ENV]: '0',
    ...(forkOptions?.env || {}),
    IS_NEXT_WORKER: 'true',
  }

  // `?? ''`: an explicit `NODE_OPTIONS: undefined` in forkOptions.env removes
  // the parent's value instead of falling back to it.
  const nodeOptions = getParsedNodeOptionsWithoutInspect(env.NODE_OPTIONS ?? '')
  // Also drop the other debugger options (`--inspect-port`, `--debug-port`,
  // `--inspect-publish-uid`, ...): a stale address must not outlive the one
  // re-attached below.
  for (const key of Object.keys(nodeOptions)) {
    if (/^(debug|inspect)/.test(key)) {
      delete nodeOptions[key]
    }
  }
  const inheritedExecArgv = removeFlags(
    process.execArgv,
    (arg) =>
      DEBUGGER_FLAG.test(arg) ||
      (isolatedMemory === true && MAX_OLD_SPACE_SIZE_FLAG.test(arg)) ||
      // An inherited CLI flag would outrank the NODE_OPTIONS added below.
      (enableSourceMaps === true && NO_SOURCE_MAPS_FLAG.test(arg)),
    (arg) => DEBUGGER_FLAG_WITH_VALUE.test(arg)
  )

  // Worker threads can't have their own debugger port; they're debuggable
  // through the parent's inspector.
  if (debuggerPortOffset != null && !enableWorkerThreads) {
    const parentDebugger = getEffectiveDebugOptions()
    const nodeDebugType = parentDebugger.type
    if (nodeDebugType && parentDebugger.address) {
      const debuggerAddress = parentDebugger.address
      const address: DebugAddress = {
        host: debuggerAddress.host,
        port:
          debuggerAddress.port === 0
            ? 0
            : // +1 reserves the base debug port for the parent process;
              // debuggerPortOffset separates different worker roles
              // (e.g. export-page = 0, so the first worker gets base + 1 + 0).
              debuggerAddress.port + 1 + debuggerPortOffset,
      }
      nodeOptions[nodeDebugType] = formatDebugAddress(address)
      // Keep the parent's restriction on where the inspector URL is published.
      if (parentDebugger.publishUid !== undefined) {
        nodeOptions['inspect-publish-uid'] = parentDebugger.publishUid
      }
    }
  }

  if (enableSourceMaps) {
    nodeOptions['enable-source-maps'] = true
  }

  if (isolatedMemory === true) {
    delete nodeOptions['max-old-space-size']
    delete nodeOptions['max_old_space_size']
  }

  const formatted = formatNodeOptions(nodeOptions)
  env.NODE_OPTIONS = formatted.nodeOptions
  const execArgv = [
    ...inheritedExecArgv,
    ...formatted.execArgv,
    ...(forkOptions?.execArgv ?? []),
  ]

  return { env: withColorSupport(env), execArgv, inheritedExecArgv }
}

function withColorSupport(
  env: Record<string, string | undefined>
): Record<string, string | undefined> {
  // Propagate color support to workers.
  // Picocolors snapshots process.env/stdout.isTTY at module load time.
  // Since worker stdio is piped, the worker's own check would disable colors.
  // We re-evaluate the parent's conditions here to opt the worker into color
  // output, while still respecting explicit opt-outs like NO_COLOR.
  if (env.FORCE_COLOR === undefined) {
    const supportsColors =
      !env.NO_COLOR &&
      !env.CI &&
      env.TERM !== 'dumb' &&
      (process.stdout.isTTY || process.stderr?.isTTY)

    if (supportsColors) {
      env.FORCE_COLOR = '1'
    }
  }

  return env
}

export class Worker {
  private _pool: WorkerPool | undefined

  private _onActivity: (() => void) | undefined
  private _onActivityAbort: (() => void) | undefined
  /**
   * Tracks whether onActivityAbort has already fired since the last
   * setOnActivityAbort() call. Reset when the caller re-registers the callback
   * so that each new progress spinner gets exactly one abort notification.
   */
  private _activityAborted = false

  /**
   * Bound exit handler registered on `process`. Stored so it can be removed
   * when the worker is ended/closed, preventing listener leaks when many
   * Worker instances are created and destroyed during a build.
   */
  private _exitHandler: (() => void) | undefined

  /**
   * Transforms forwarding the pool's stdout/stderr to the parent process.
   * `shutdown()` waits for them so all worker output has been written when
   * it resolves.
   */
  private _outputForwarders: Transform[] = []

  private _killRecovery: WorkerKillRecovery | undefined
  /** The recovery in progress, shared by kills that happen close together. */
  private _pendingRecovery: Promise<void> | undefined
  /**
   * The recovery for the latest kill, kept after it settles: the calls that
   * worker ran see their rejection only after it may have settled.
   */
  private _latestRecovery: Promise<void> = Promise.resolve()

  constructor(workerPath: string, options: WorkerOptions) {
    const {
      workerName,
      enableSourceMaps,
      timeout,
      onRestart,
      onWorkerExit,
      debuggerPortOffset,
      isolatedMemory,
      onActivity,
      onActivityAbort,
      exposedMethods,
      getWorkerSlot,
      enableWorkerThreads,
      sanitizeArgs,
      maxWorkers: maxWorkersOption,
      maxRetries = 0,
      workerKillRecovery,
      concurrencyPerWorker,
      forkOptions,
      forkServer,
      maxBootingWorkers,
    } = options

    this._onActivity = onActivity
    this._onActivityAbort = onActivityAbort
    this._killRecovery = workerKillRecovery
    if (workerKillRecovery) {
      let workers = workersByBudget.get(workerKillRecovery.budget)
      if (!workers) {
        workers = new Set()
        workersByBudget.set(workerKillRecovery.budget, workers)
      }
      workers.add(this)
    }

    const {
      env: workerEnv,
      execArgv,
      inheritedExecArgv,
    } = buildWorkerEnv({
      debuggerPortOffset,
      enableSourceMaps,
      isolatedMemory,
      enableWorkerThreads,
      forkOptions,
    })

    // Register an exit handler to ensure workers are cleaned up.
    // We keep a reference so it can be removed when shutdown()/shutdownNow() is called.
    this._exitHandler = () => {
      this.shutdownNow()
    }
    process.on('exit', this._exitHandler)

    const onActivityAbortImpl = () => {
      if (!this._activityAborted) {
        this._activityAborted = true
        this._onActivityAbort?.()
      }
    }

    const pool = new WorkerPool({
      workerPath,
      maxWorkers: maxWorkersOption ?? Math.max(os.cpus().length - 1, 1),
      concurrencyPerWorker: concurrencyPerWorker ?? 1,
      enableWorkerThreads: enableWorkerThreads ?? false,
      sanitizeArgs,
      maxBootingWorkers,
      timeout,
      forkOptions: {
        env: workerEnv,
        execArgv,
      },
      inheritedExecArgv,
      onExternalKill: workerKillRecovery
        ? (kill) => this._onExternalKill(kill)
        : undefined,
      forkServer,
      onWorkerExit,
      onCustomMessage: (data) => {
        if (
          data &&
          typeof data === 'object' &&
          'type' in data &&
          data.type === 'activity'
        ) {
          this._onActivity?.()
        }
      },
    })

    this._pool = pool

    // Pipe stdout/stderr through a Transform that aborts the activity
    // spinner on first output, then forwards data to the parent process.
    const createAbortTransform = () =>
      new Transform({
        transform(chunk, _encoding, callback) {
          onActivityAbortImpl()
          callback(null, chunk)
        },
      })
    const stdoutForwarder = createAbortTransform()
    const stderrForwarder = createAbortTransform()
    pool.getStdout().pipe(stdoutForwarder).pipe(process.stdout)
    pool.getStderr().pipe(stderrForwarder).pipe(process.stderr)
    this._outputForwarders = [stdoutForwarder, stderrForwarder]

    const outOfRecoveriesError = (
      code: number | null,
      signal: string | null
    ) => {
      const error = new WorkerExitError(code, signal, workerName)
      error.message +=
        '. It was killed from outside the build, possibly for running out of memory, and kept getting killed after retrying.'
      return error
    }

    const dispatchWithRetry = async (
      method: string,
      args: unknown[]
    ): Promise<unknown> => {
      const slot = getWorkerSlot?.(method, args)
      let retries = 0
      let killRetries = 0
      for (;;) {
        const currentPool = this._pool
        if (!currentPool) {
          throw new Error(
            'Worker is shut down, no more calls can be done to it'
          )
        }
        // Once workers kept getting killed, don't start more work, including
        // work that can't be replayed (its caller handles the failure).
        if (this._killRecovery?.budget.exhausted) {
          throw outOfRecoveriesError(null, 'SIGKILL')
        }
        try {
          const result = await (slot === undefined
            ? currentPool.dispatch(method, args)
            : currentPool.dispatch(method, args, slot))
          // The budget ran out while this call ran (e.g. an idle worker was
          // killed): fail it too, so the build stops instead of going on.
          if (this._killRecovery?.budget.exhausted) {
            throw outOfRecoveriesError(null, 'SIGKILL')
          }
          return result
        } catch (error) {
          if (error instanceof WorkerExitError) {
            const killRecovery = this._killRecovery
            let outOfMemory = false
            if (killRecovery && isExternalWorkerKill(error)) {
              const recoverable = killRecovery.isRecoverable(method)
              if (
                recoverable &&
                !killRecovery.budget.exhausted &&
                killRetries < killRecovery.maxRetriesPerCall
              ) {
                killRetries++
                // A failed recovery fails the call with its error.
                await this._latestRecovery
                continue
              }
              outOfMemory = recoverable || !!killRecovery.budget.exhausted
            }
            if (!outOfMemory && retries < maxRetries) {
              onRestart?.(method, args, retries)
              retries++
              continue
            }
            if (outOfMemory) {
              throw outOfRecoveriesError(error.code, error.signal)
            }
            // Re-throw with workerName for a user-friendly message
            if (workerName) {
              throw new WorkerExitError(error.code, error.signal, workerName, {
                killedByPool: error.killedByPool,
              })
            }
          }
          throw error
        }
      }
    }

    for (const method of exposedMethods) {
      if (method.startsWith('_')) continue
      // Exposed methods are added dynamically, one per entry.
      ;(this as Worker & Record<string, unknown>)[method] = (
        ...args: any[]
      ) => {
        return dispatchWithRetry(method, args)
      }
    }
  }

  /**
   * Called by the pool, synchronously, when a worker was killed from outside
   * it. Takes one kill from the budget and starts (or joins) the recovery;
   * the pool holds back queued calls until it settles. Once the budget is used
   * up, queued calls fail and new ones aren't started.
   */
  private _onExternalKill(kill: ExternalKill): Promise<void> | undefined {
    const killRecovery = this._killRecovery
    if (!killRecovery) return undefined
    if (killRecovery.budget.remaining <= 0) {
      killRecovery.budget.exhausted = true
      // Stop the queued work of every `Worker` sharing this budget, not only
      // this one's: work queued in another pool would otherwise still start
      // once that pool has a free worker.
      const error = new WorkerExitError(kill.code, kill.signal)
      for (const worker of workersByBudget.get(killRecovery.budget) ?? [this]) {
        worker._pool?.rejectQueued(error)
      }
      return undefined
    }
    killRecovery.budget.remaining--
    killRecovery.onRecover?.(kill.methods)
    if (!this._pendingRecovery) {
      const pending: Promise<void> = killRecovery.recover().finally(() => {
        if (this._pendingRecovery === pending) {
          this._pendingRecovery = undefined
        }
      })
      // The calls retried after it see a failure; don't report it twice.
      pending.catch(() => {})
      this._pendingRecovery = pending
    }
    this._latestRecovery = this._pendingRecovery
    return this._pendingRecovery
  }

  /**
   * For callers that retry killed work themselves (e.g. the adaptive static
   * generation scheduler): wait for the recovery from a worker killed from
   * outside the pool (see `isExternalWorkerKill`). Resolves to false when no
   * `workerKillRecovery` is configured or its budget is used up, and rejects
   * when the recovery failed.
   */
  async recoverFromWorkerKill(): Promise<boolean> {
    if (!this._killRecovery || this._killRecovery.budget.exhausted) {
      return false
    }
    await this._latestRecovery
    return true
  }

  probeExistingWorkers<T>(
    method: string,
    timeoutMs: number,
    ...args: unknown[]
  ): Promise<Map<number, T | undefined>> {
    if (!this._pool) {
      throw new Error('Worker is shut down, no more calls can be done to it')
    }
    return this._pool.probeExistingWorkers(method, args, timeoutMs) as Promise<
      Map<number, T | undefined>
    >
  }

  setOnActivity(onActivity: (() => void) | undefined): void {
    this._onActivity = onActivity
  }
  setOnActivityAbort(onActivityAbort: (() => void) | undefined): void {
    this._onActivityAbort = onActivityAbort
    // Reset the guard so the new callback fires on the next stdout/stderr output.
    this._activityAborted = false
  }

  /** Remove the `process.on('exit')` handler to prevent listener leaks */
  private _removeExitHandler(): void {
    if (this._exitHandler) {
      process.removeListener('exit', this._exitHandler)
      this._exitHandler = undefined
    }
  }

  async shutdown(): Promise<{ forceExited: boolean }> {
    const pool = this._pool
    if (!pool) {
      throw new Error('Worker is ended, no more calls can be done to it')
    }
    this._pool = undefined
    this._removeExitHandler()
    this._leaveKillBudget()
    const forwarders = this._outputForwarders
    this._outputForwarders = []
    const result = await pool.shutdown()
    // The pool has ended its streams; wait until everything they carried
    // has been written to the parent's stdout/stderr, so the build doesn't
    // exit before printing the workers' last diagnostics.
    await Promise.all(
      forwarders.map((forwarder) =>
        finished(forwarder, { writable: false }).catch(() => {})
      )
    )
    return result
  }

  /**
   * Quietly end the worker if it exists
   */
  shutdownNow(): void {
    if (this._pool) {
      this._pool.shutdownNow()
      this._pool = undefined
    }
    this._removeExitHandler()
    this._leaveKillBudget()
  }

  /** Stop sharing the kill budget once this `Worker` has shut down. */
  private _leaveKillBudget(): void {
    if (this._killRecovery) {
      workersByBudget.get(this._killRecovery.budget)?.delete(this)
    }
  }
}
