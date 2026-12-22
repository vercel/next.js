import type { ChildProcess } from 'child_process'
import { fork } from 'child_process'
import { Worker as NodeWorker } from 'worker_threads'
import { PassThrough } from 'stream'
import type { Readable } from 'stream'
import { finished } from 'stream/promises'
import path from 'path'
import { createPromiseWithResolvers } from '../../shared/lib/promise-with-resolvers'
import { WORKER_OOM_SCORE_ADJ_ENV } from './oom-score'
import type { ForkServer, ForkServerWorkerProcess } from './fork-server'
import {
  CHILD_MESSAGE_INITIALIZE,
  CHILD_MESSAGE_CALL,
  CHILD_MESSAGE_END,
  PARENT_MESSAGE_OK,
  PARENT_MESSAGE_CLIENT_ERROR,
  PARENT_MESSAGE_SETUP_ERROR,
  PARENT_MESSAGE_CUSTOM,
  PARENT_MESSAGE_READY,
  PARENT_MESSAGE_LOAD_ERROR,
  type ParentMessage,
  type ChildMessageInitialize,
  type SerializedErrorCause,
} from './types'

/**
 * Create an error with the named global constructor (e.g. TypeError,
 * RangeError) when there is one, or a plain `Error`.
 */
/**
 * Built-in error constructors whose first argument isn't the message. The
 * other arguments (e.g. an AggregateError's `errors`) aren't sent.
 */
const ERROR_CONSTRUCTOR_ARGS: Record<string, (message: string) => unknown[]> = {
  AggregateError: (message) => [[], message],
  SuppressedError: (message) => [undefined, undefined, message],
}

function createError(name: string, message: string): Error {
  const ErrorConstructor = (globalThis as Record<string, unknown>)[name]
  if (
    typeof ErrorConstructor === 'function' &&
    (ErrorConstructor === Error || ErrorConstructor.prototype instanceof Error)
  ) {
    const args = Object.prototype.hasOwnProperty.call(
      ERROR_CONSTRUCTOR_ARGS,
      name
    )
      ? ERROR_CONSTRUCTOR_ARGS[name](message)
      : [message]
    let error: Error
    try {
      error = Reflect.construct(ErrorConstructor, args)
    } catch {
      return new Error(message)
    }
    // A constructor that takes its arguments in another order still gets the
    // message.
    if (error.message !== message) {
      Object.defineProperty(error, 'message', {
        value: message,
        enumerable: false,
        configurable: true,
        writable: true,
      })
    }
    return error
  }
  return new Error(message)
}

/**
 * Set the jest-worker compatible `type` property (the name of the error's
 * constructor in the worker). It's non-enumerable, so it doesn't show up when
 * the error is printed.
 */
function setErrorType(error: Error, type: unknown): void {
  Object.defineProperty(error, 'type', {
    value: type,
    enumerable: false,
    configurable: true,
    writable: true,
  })
}

/**
 * Restore the `name` of an error thrown in a worker, when it isn't the name of
 * the recreated error's class (e.g. a custom error class that sets `name` on
 * its prototype). Called after copying the error's own properties, which
 * include a `name` that was an own property (e.g. a class field). It's
 * non-enumerable, like a `name` inherited from the prototype, so it doesn't
 * show up as a property when the error is printed.
 */
function setErrorName(error: Error, name: string): void {
  if (error.name !== name) {
    Object.defineProperty(error, 'name', {
      value: name,
      enumerable: false,
      configurable: true,
      writable: true,
    })
  }
}

/** Recreate the `cause` of an error thrown in a worker. */
function deserializeCause(cause: SerializedErrorCause): unknown {
  if ('value' in cause) {
    return cause.value
  }
  const error = createError(cause.name, cause.message)
  error.stack = cause.stack
  Object.assign(error, cause.properties)
  setErrorName(error, cause.name)
  // JSON (child processes) sends a missing cause as `null`.
  if (cause.cause != null) {
    setErrorCause(error, cause.cause)
  }
  return error
}

/** Set `cause` as a non-enumerable property, like `new Error(msg, { cause })`. */
function setErrorCause(error: Error, cause: SerializedErrorCause): void {
  // Neither a wrapped value nor an error description, e.g. `{}` after JSON
  // dropped a value it can't represent: there's no cause to restore.
  if (!('value' in cause) && typeof cause.message !== 'string') {
    return
  }
  Object.defineProperty(error, 'cause', {
    value: deserializeCause(cause),
    enumerable: false,
    configurable: true,
    writable: true,
  })
}

/**
 * Error thrown when a worker process exits unexpectedly (non-zero exit code
 * or signal). Callers can use `instanceof WorkerExitError` to distinguish
 * worker crashes from errors thrown by worker methods.
 */
export class WorkerExitError extends Error {
  code: number | null
  signal: string | null
  /**
   * The pool killed the worker itself (e.g. it hung while booting), or the
   * fork server that spawned it did (e.g. it was lost), so the exit wasn't
   * caused by anything outside the pool, like the OOM killer.
   */
  killedByPool: boolean

  constructor(
    code: number | null,
    signal: string | null,
    workerName?: string,
    { killedByPool = false }: { killedByPool?: boolean } = {}
  ) {
    super(
      `${workerName ?? 'Worker'} exited with code: ${code} and signal: ${signal}`
    )
    this.name = 'WorkerExitError'
    this.code = code
    this.signal = signal
    this.killedByPool = killedByPool
  }
}

export interface WorkerPoolOptions {
  /** Absolute path to the worker module */
  workerPath: string
  /** Maximum number of workers to spawn */
  maxWorkers: number
  /**
   * Maximum concurrent calls per worker (default: 1).
   * A new worker is spawned when all existing workers are at this limit
   * (up to maxWorkers). Beyond that, tasks are queued in FIFO order.
   */
  concurrencyPerWorker?: number
  /** Use worker_threads instead of child_process (default: false) */
  enableWorkerThreads?: boolean
  /**
   * When using worker_threads, JSON round-trip call arguments before posting
   * them so non-serializable values (e.g. functions) are stripped instead of
   * making structured clone throw, matching child_process behaviour. Set to
   * false to pass arguments through structured clone unchanged, e.g. to send
   * a `SharedArrayBuffer` or typed arrays. Has no effect for child_process
   * workers. (default: true)
   */
  sanitizeArgs?: boolean
  /** Options for child_process.fork() or worker_threads.Worker */
  forkOptions?: {
    env?: Partial<NodeJS.ProcessEnv>
    execArgv?: string[]
  }
  /**
   * The leading part of `forkOptions.execArgv` that is inherited from the
   * parent's `process.execArgv` (the rest was requested by the caller). A
   * worker thread that rejects some of these flags is created again without
   * them, since they already apply to the whole process. Rejected requested
   * flags are an error. (default: none inherited)
   */
  inheritedExecArgv?: readonly string[]
  /**
   * Spawn child_process workers through this fork server instead of forking
   * the current process, while it is available. Has no effect for
   * worker_threads. (default: fork the current process)
   */
  forkServer?: ForkServer
  /** Arguments passed to the optional setup() function in the worker module */
  setupArgs?: unknown[]
  /**
   * Maximum number of workers that can be in the "booting" state at once.
   * A worker is booting from the moment it is spawned until it sends a
   * PARENT_MESSAGE_READY after loading its module and running setup().
   * This prevents resource contention when many tasks arrive simultaneously.
   * (default: Math.ceil(maxWorkers / 4))
   */
  maxBootingWorkers?: number
  /**
   * Per-worker inactivity timeout in milliseconds. When a worker with
   * in-flight requests doesn't report any activity (message completion or
   * custom activity message) within this window, it is killed and a
   * replacement is spawned. (default: no timeout)
   */
  timeout?: number
  /** Called when any worker reports activity (used for progress indicators) */
  onActivity?: () => void
  /** Called when a worker process exits unexpectedly */
  onWorkerExit?: (code: number | null, signal: string | null) => void
  /**
   * Called synchronously when a worker was killed with SIGKILL from outside
   * the pool (e.g. by the OOM killer), before its calls are rejected, with the
   * methods it was running (none while booting or idle). When it returns a
   * promise, queued and newly dispatched calls wait, and no workers are
   * spawned for them, until that promise settles.
   */
  onExternalKill?: (kill: ExternalKill) => Promise<unknown> | undefined
  /** Called when a worker sends a custom message */
  onCustomMessage?: (message: unknown) => void
}

/** A worker killed with SIGKILL from outside the pool (see `onExternalKill`). */
export interface ExternalKill {
  code: number | null
  signal: string
  /** Methods of the calls the worker was running. */
  methods: string[]
}

/** Resolve/reject callbacks stored for an in-flight request sent to a worker */
interface PendingRequest {
  method: string
  resolve: (value: unknown) => void
  reject: (error: unknown) => void
}

/** A task waiting in the FIFO queue until a worker has capacity to accept it */
interface QueuedTask {
  method: string
  args: unknown[]
  slot: number | undefined
  resolve: (value: unknown) => void
  reject: (error: unknown) => void
}

const enum WorkerState {
  /** Worker has been spawned but hasn't sent PARENT_MESSAGE_READY yet */
  BOOTING = 0,
  /** Worker is ready to accept calls */
  RUNNING = 1,
  /** Worker is being shut down (graceful or forced) */
  SHUTTING_DOWN = 2,
}

interface PoolWorker {
  /** Stable slot for callers that keep state on a worker between calls. */
  slot: number
  /** The underlying child process (forked or spawned by the fork server) or worker thread */
  process: ChildProcess | ForkServerWorkerProcess | NodeWorker
  /** Uniform handle for message passing and lifecycle management */
  handle: WorkerHandle
  /** Map of in-flight request IDs to their resolve/reject callbacks */
  activeRequests: Map<number, PendingRequest>
  /** Probes waiting for a booting or busy worker to have capacity. */
  availabilityWaiters?: Set<() => void>
  /** Current lifecycle state of this worker */
  state: WorkerState
  /** Timestamp of last activity on this worker (used for timeout detection) */
  lastActivity: number
}

/** Milliseconds to wait for a worker to exit gracefully before force-killing it */
const FORCE_EXIT_DELAY = 5000

/**
 * Force-exit delay used while CPU profiling (`NEXT_CPU_PROF`) is enabled.
 * Workers write their profile while exiting (see `server/lib/cpu-profile.ts`),
 * and a large profile can take longer than FORCE_EXIT_DELAY to write.
 */
const CPU_PROFILE_FORCE_EXIT_DELAY = 60_000

/**
 * How many workers in a row may exit (or time out) before becoming ready
 * before the pool stops replacing them and rejects the calls waiting for
 * them (see `_handleBootFailure`).
 */
const MAX_CONSECUTIVE_BOOT_FAILURES = 3

/**
 * The subset of the `ChildProcess` API used by the pool. Implemented by forked
 * `ChildProcess`es and by `ForkServerWorkerProcess`.
 */
interface ChildProcessLike extends NodeJS.EventEmitter {
  /** Undefined until the process started, and if it failed to start */
  readonly pid?: number | undefined
  send(message: unknown, callback: (error: Error | null) => void): boolean
  kill(signal?: NodeJS.Signals): boolean
  stdout: NodeJS.ReadableStream | null
  stderr: NodeJS.ReadableStream | null
  /** Set by `ForkServerWorkerProcess` when the fork server killed it. */
  readonly killedByForkServer?: boolean
}

/**
 * A worker abstraction that wraps `ChildProcess`, `ForkServerWorkerProcess`
 * and `NodeWorker`, exposing a uniform interface for message passing, exit
 * handling, and lifecycle management. This avoids repeated `instanceof`
 * checks throughout the pool logic.
 */
class WorkerHandle {
  private _thread: NodeWorker | null
  private _process: ChildProcessLike | null

  constructor(proc: ChildProcess | ForkServerWorkerProcess | NodeWorker) {
    if (proc instanceof NodeWorker) {
      this._thread = proc
      this._process = null
    } else {
      this._thread = null
      this._process = proc
    }
  }

  /**
   * Whether the fork server that spawned this worker killed it itself (see
   * `ForkServerWorkerProcess.killedByForkServer`).
   */
  get killedByForkServer(): boolean {
    return this._process?.killedByForkServer === true
  }

  /** Send a message to the worker */
  send(message: unknown[]): void {
    if (this._thread) {
      this._thread.postMessage(message)
    } else {
      this._process!.send(message, () => {})
    }
  }

  /** Listen for messages from the worker */
  onMessage(callback: (message: ParentMessage) => void): void {
    if (this._thread) {
      this._thread.on('message', callback)
    } else {
      this._process!.on('message', callback)
    }
  }

  /** Listen for exit events. worker_threads only emits a code; signal is null. */
  onExit(callback: (code: number | null, signal: string | null) => void): void {
    if (this._thread) {
      this._thread.on('exit', (code) => callback(code, null))
    } else {
      this._process!.on('exit', callback)
    }
  }

  /**
   * Wait for the worker to exit. A process that fails to start only emits
   * 'error' and never exits, so that counts too.
   */
  waitForExit(): Promise<void> {
    return new Promise<void>((resolve) => {
      if (this._thread) {
        this._thread.once('exit', () => resolve())
      } else {
        const proc = this._process!
        proc.once('exit', () => resolve())
        proc.on('error', () => {
          // Errors of a running process don't mean that it exited.
          if (proc.pid === undefined) resolve()
        })
      }
    })
  }

  /**
   * Listen for spawn/communication errors. Without this, errors like
   * "failed to fork" would surface as unhandled 'error' events.
   */
  onError(callback: (error: Error) => void): void {
    if (this._thread) {
      this._thread.on('error', callback)
    } else {
      this._process!.on('error', callback)
    }
  }

  /** Get a readable stream (stdout or stderr) from the worker */
  getOutputStream(type: 'stdout' | 'stderr'): NodeJS.ReadableStream | null {
    if (this._thread) {
      return this._thread[type]
    }
    return this._process![type] ?? null
  }

  /** Force-kill (SIGKILL for processes, terminate for threads) */
  forceKill(): void {
    if (this._thread) {
      this._thread.terminate()
    } else {
      this._process!.kill('SIGKILL')
    }
  }
}

/**
 * Low-level worker pool that manages process/thread lifecycle, task dispatch,
 * and queue draining. Workers are spawned lazily on the first dispatch and
 * scale up to `maxWorkers`. Use `dispatch()` to call exported functions in the
 * worker module and `shutdown()` or `shutdownNow()` to shut down.
 */
export class WorkerPool {
  private _options: Required<
    Pick<
      WorkerPoolOptions,
      | 'workerPath'
      | 'maxWorkers'
      | 'concurrencyPerWorker'
      | 'enableWorkerThreads'
      | 'sanitizeArgs'
      | 'maxBootingWorkers'
    >
  > &
    WorkerPoolOptions

  /** All workers currently alive (booting, running, or shutting down) */
  private _allWorkers = new Set<PoolWorker>()
  /** Workers in RUNNING state with available concurrency slots */
  private _availableWorkers = new Set<PoolWorker>()
  /** FIFO queue of tasks waiting for a worker with available capacity */
  private _taskQueue: QueuedTask[] = []
  /** Monotonically increasing counter for correlating requests to responses */
  private _nextRequestId = 1
  /** Set to true once `shutdown()` or `shutdownNow()` is called; prevents new dispatches */
  private _ending = false
  /** Number of workers currently in the booting state */
  private _bootingCount = 0
  /**
   * Workers that exited or timed out before PARENT_MESSAGE_READY since the
   * last one that became ready. Bounds respawning when workers can't boot.
   */
  private _consecutiveBootFailures = 0
  /** Merged stdout from all workers, piped through a PassThrough stream */
  private _stdout: PassThrough
  /** Merged stderr from all workers, piped through a PassThrough stream */
  private _stderr: PassThrough

  /**
   * Set while queued calls are held back after a worker was killed from
   * outside the pool (see `onExternalKill`).
   */
  private _paused = false
  private _pauseToken = 0

  /** Interval handle for periodic timeout checks (null when timeout is disabled) */
  private _timeoutInterval: ReturnType<typeof setInterval> | null = null

  /**
   * Create a new pool. No workers are spawned until the first `dispatch()` call.
   * Validates options and applies defaults for optional fields.
   */
  constructor(options: WorkerPoolOptions) {
    this._options = {
      ...options,
      concurrencyPerWorker: options.concurrencyPerWorker ?? 1,
      enableWorkerThreads: options.enableWorkerThreads ?? false,
      sanitizeArgs: options.sanitizeArgs ?? true,
      maxBootingWorkers:
        options.maxBootingWorkers ?? Math.ceil(options.maxWorkers / 4),
    }

    if (this._options.maxBootingWorkers < 1) {
      throw new Error('maxBootingWorkers must be at least 1')
    }

    if (!path.isAbsolute(this._options.workerPath)) {
      this._options.workerPath = require.resolve(this._options.workerPath)
    }

    this._stdout = new PassThrough()
    this._stderr = new PassThrough()

    // Each worker pipes into these streams, adding several listeners per
    // pipe (unpipe, error, close, finish). With many workers the default
    // limit of 10 is exceeded, triggering a spurious warning.
    this._stdout.setMaxListeners(this._options.maxWorkers + 5)
    this._stderr.setMaxListeners(this._options.maxWorkers + 5)

    // Start periodic timeout checks when timeout is configured
    if (this._options.timeout) {
      this._timeoutInterval = setInterval(
        () => this._checkTimeouts(),
        Math.max(Math.floor(this._options.timeout / 2), 500)
      )
      this._timeoutInterval.unref()
    }
  }

  // ---------------------------------------------------------------------------
  // Public API
  // ---------------------------------------------------------------------------

  /**
   * Dispatch a method call to a worker.
   *
   * Workers are spawned lazily: the first dispatch creates the first worker,
   * subsequent dispatches reuse existing workers or spawn new ones up to
   * `maxWorkers`. When every worker is at its `concurrencyPerWorker` limit
   * the task is placed in a FIFO queue and drained as workers complete calls.
   */
  dispatch(method: string, args: unknown[], slot?: number): Promise<unknown> {
    if (this._ending) {
      return Promise.resolve().then(() => {
        throw new Error('Worker pool is ending, no more calls can be made')
      })
    }

    if (
      slot !== undefined &&
      (!Number.isInteger(slot) || slot < 0 || slot >= this._options.maxWorkers)
    ) {
      return Promise.reject(new Error(`Invalid worker slot: ${slot}`))
    }

    return new Promise<unknown>((resolve, reject) => {
      // While paused (see `onExternalKill`), calls wait in the queue.
      if (this._paused) {
        this._taskQueue.push({ method, args, slot, resolve, reject })
        return
      }

      // Try to find a ready worker with available concurrency slots
      const worker = this._findAvailableWorker(slot)
      if (worker) {
        this._sendCall(worker, method, args, resolve, reject)
        return
      }

      // If we can spawn more workers and haven't hit the booting limit,
      // start one but enqueue the task — the worker may take a while to
      // spawn and another worker could become ready first.
      if (this._canSpawnWorker() && !this._hasWorkerInSlot(slot)) {
        try {
          this._spawnWorker(slot)
        } catch (err) {
          // The worker can't be created (e.g. a worker thread rejected its
          // flags). Queue the task only if an existing worker can run it.
          if (slot !== undefined || this._allWorkers.size === 0) {
            reject(err)
            return
          }
        }
      }

      // Queue the task; it will be dispatched when a worker becomes ready
      // or finishes a previous call.
      this._taskQueue.push({ method, args, slot, resolve, reject })
    })
  }

  /**
   * Probe the workers that already exist, waiting briefly for capacity.
   * Workers that exit are omitted. Live workers whose probe fails or misses
   * the deadline are included with an undefined result.
   */
  async probeExistingWorkers(
    method: string,
    args: unknown[],
    timeoutMs: number
  ): Promise<Map<number, unknown>> {
    const results = new Map<number, unknown>()
    if (this._ending) return results
    const workers = [...this._allWorkers]
    const samples = await Promise.all(
      workers.map((worker) =>
        this._probeWorker(worker, method, args, timeoutMs)
      )
    )
    if (!this._ending) {
      for (const [i, worker] of workers.entries()) {
        if (this._allWorkers.has(worker)) {
          results.set(worker.slot, samples[i])
        }
      }
    }
    return results
  }

  private async _probeWorker(
    worker: PoolWorker,
    method: string,
    args: unknown[],
    timeoutMs: number
  ): Promise<unknown> {
    const { promise, resolve, reject } = createPromiseWithResolvers<unknown>()
    let requestId: number | undefined
    const onAvailable = () => {
      if (this._ending || !this._availableWorkers.has(worker)) return
      worker.availabilityWaiters?.delete(onAvailable)
      requestId = this._sendCall(worker, method, args, resolve, reject)
    }
    const waiters = (worker.availabilityWaiters ??= new Set())
    const timer = setTimeout(() => resolve(undefined), timeoutMs)
    waiters.add(onAvailable)

    try {
      onAvailable()
      return await promise
    } catch {
      // The caller can account for a missing sample while other probes finish.
      return undefined
    } finally {
      clearTimeout(timer)
      waiters.delete(onAvailable)
      // Ignore a late sample and release capacity for rendering.
      if (requestId !== undefined && worker.activeRequests.delete(requestId)) {
        this._markAvailableIfRunning(worker)
        this._drainQueue(worker)
      }
    }
  }

  /** Returns the merged stdout stream from all worker processes */
  getStdout(): PassThrough {
    return this._stdout
  }

  /** Returns the merged stderr stream from all worker processes */
  getStderr(): PassThrough {
    return this._stderr
  }

  /** Returns the number of currently alive workers (including booting ones) */
  getWorkerCount(): number {
    return this._allWorkers.size
  }

  /**
   * Reject every queued call (not the ones already running) with `error`,
   * e.g. when the caller gives up after workers kept getting killed.
   */
  rejectQueued(error: Error): void {
    const queued = this._taskQueue
    this._taskQueue = []
    for (const task of queued) {
      task.reject(error)
    }
  }

  /**
   * Gracefully shut down all workers.
   *
   * Sends CHILD_MESSAGE_END to each worker, waits for exit (with a
   * FORCE_EXIT_DELAY safety timeout, or CPU_PROFILE_FORCE_EXIT_DELAY while
   * CPU profiling), waits for the worker's stdout/stderr to be fully
   * forwarded (bounded by the same delay), and rejects any queued or
   * in-flight requests that haven't completed.
   */
  async shutdown(): Promise<{ forceExited: boolean }> {
    this._ending = true
    this._clearTimeoutInterval()

    const forceExitDelay = process.env.NEXT_CPU_PROF
      ? CPU_PROFILE_FORCE_EXIT_DELAY
      : FORCE_EXIT_DELAY

    // Reject queued tasks that will never be dispatched
    for (const task of this._taskQueue) {
      task.reject(new Error('Worker pool ended before task could be processed'))
    }
    this._taskQueue = []

    const results = await Promise.all(
      [...this._allWorkers].map(async (worker) => {
        worker.state = WorkerState.SHUTTING_DOWN

        // Send END message to trigger teardown in the child
        worker.handle.send([CHILD_MESSAGE_END])

        // Wait for exit with timeout — if the child doesn't exit within
        // forceExitDelay we force-kill it
        let forceExited = false
        const exitPromise = worker.handle.waitForExit()
        const timeout = setTimeout(() => {
          worker.handle.forceKill()
          forceExited = true
        }, forceExitDelay)

        await exitPromise
        clearTimeout(timeout)

        // 'exit' can fire before the worker's last stdout/stderr chunks are
        // read, so wait for its streams to end before ending the merged ones.
        await this._drainOutput(worker, forceExitDelay)

        return forceExited
      })
    )

    this._allWorkers.clear()
    this._availableWorkers.clear()
    this._stdout.end()
    this._stderr.end()

    return { forceExited: results.some(Boolean) }
  }

  /**
   * Wait until an exited worker's stdout/stderr have ended, so all of their
   * output is forwarded to the merged pool streams. Gives up after
   * `timeoutMs`, e.g. when a grandchild process inherited the pipe and keeps
   * it open; the streams are then detached (later output is discarded instead
   * of being written to the ended pool streams) and unref'd, so the open pipe
   * doesn't keep the parent process alive.
   */
  private async _drainOutput(
    worker: PoolWorker,
    timeoutMs: number
  ): Promise<void> {
    const pipes: Array<[Readable, PassThrough]> = []
    const stdout = worker.handle.getOutputStream('stdout')
    const stderr = worker.handle.getOutputStream('stderr')
    if (stdout) pipes.push([stdout as Readable, this._stdout])
    if (stderr) pipes.push([stderr as Readable, this._stderr])
    if (pipes.length === 0) return

    let timer: ReturnType<typeof setTimeout> | undefined
    const abort = new AbortController()
    const timedOut = await Promise.race([
      Promise.all(
        pipes.map(([source]) =>
          // A destroyed or errored stream counts as done.
          finished(source, { writable: false, signal: abort.signal }).catch(
            () => {}
          )
        )
      ).then(() => false),
      new Promise<boolean>((resolve) => {
        timer = setTimeout(() => resolve(true), timeoutMs)
      }),
    ])
    clearTimeout(timer)
    // Remove the remaining finished() listeners.
    abort.abort()

    if (timedOut) {
      for (const [source, target] of pipes) {
        source.unpipe(target)
        // Keep reading so whoever still holds the pipe doesn't block on it,
        // but don't let the open pipe keep the parent process alive.
        source.resume()
        ;(source as Partial<{ unref(): void }>).unref?.()
      }
    }
  }

  /**
   * Force-kill all workers immediately.
   * All in-flight requests and queued tasks are rejected.
   */
  shutdownNow(): void {
    this._ending = true
    this._clearTimeoutInterval()
    for (const task of this._taskQueue) {
      task.reject(new Error('Worker pool closed'))
    }
    this._taskQueue = []

    for (const worker of this._allWorkers) {
      worker.state = WorkerState.SHUTTING_DOWN
      this._rejectActiveRequests(worker, new Error('Worker pool closed'))
      worker.handle.forceKill()
    }
    this._allWorkers.clear()
    this._availableWorkers.clear()
    this._stdout.end()
    this._stderr.end()
  }

  // ---------------------------------------------------------------------------
  // Internal: worker lifecycle
  // ---------------------------------------------------------------------------

  /** Pick a RUNNING worker with available concurrency slots (O(1) from set) */
  private _findAvailableWorker(slot?: number): PoolWorker | null {
    if (slot !== undefined) {
      for (const worker of this._availableWorkers) {
        if (worker.slot === slot) return worker
      }
      return null
    }
    const first = this._availableWorkers.values().next()
    return first.done ? null : first.value
  }

  private _hasWorkerInSlot(slot: number | undefined): boolean {
    if (slot === undefined) return false
    for (const worker of this._allWorkers) {
      if (worker.slot === slot) return true
    }
    return false
  }

  /**
   * `execArgv` for worker threads, once known to be accepted. `null` until the
   * first thread is created.
   */
  private _threadExecArgv: string[] | undefined | null = null

  /**
   * Create a worker thread. Threads reject V8 and per-process flags in an
   * explicit `execArgv` (ERR_WORKER_INVALID_EXEC_ARGV), although they accept
   * them when inheriting the parent's flags (`execArgv: undefined`). When all
   * rejected flags are inherited from the parent (`inheritedExecArgv`), they
   * already apply to the whole process, so they're dropped and the thread is
   * created once more. Anything else (a rejected flag the caller requested,
   * an unrecognized error message, or a rejected retry) is thrown: falling
   * back to inheriting would silently drop requested flags and bring back
   * debugger flags.
   */
  private _createThread(threadChildPath: string): NodeWorker {
    const { forkOptions } = this._options
    let execArgv = this._threadExecArgv
    if (execArgv === null) {
      execArgv = forkOptions?.execArgv
      const inherited = this._options.inheritedExecArgv ?? []
      if (
        execArgv &&
        execArgv.length === inherited.length &&
        execArgv.length === process.execArgv.length &&
        execArgv.every((arg, i) => arg === process.execArgv[i])
      ) {
        // Nothing requested and nothing removed from the parent's flags:
        // inherit them, which can't fail execArgv validation.
        execArgv = undefined
      }
    }
    try {
      return this._newThread(threadChildPath, execArgv)
    } catch (err) {
      const retryExecArgv = this._withoutRejectedInheritedFlags(execArgv, err)
      if (!retryExecArgv) {
        throw err
      }
      return this._newThread(threadChildPath, retryExecArgv)
    }
  }

  private _newThread(
    threadChildPath: string,
    execArgv: string[] | undefined
  ): NodeWorker {
    const worker = new NodeWorker(threadChildPath, {
      eval: false,
      stderr: true,
      stdout: true,
      env: this._options.forkOptions?.env,
      execArgv,
    })
    this._threadExecArgv = execArgv
    return worker
  }

  /**
   * If `err` rejects only flags in the inherited part of `execArgv`, returns
   * `execArgv` without them; otherwise `undefined`.
   */
  private _withoutRejectedInheritedFlags(
    execArgv: string[] | undefined | null,
    err: unknown
  ): string[] | undefined {
    if (
      !execArgv ||
      (err as NodeJS.ErrnoException)?.code !== 'ERR_WORKER_INVALID_EXEC_ARGV'
    ) {
      return undefined
    }
    const match = /invalid execArgv flags: (.*)$/.exec((err as Error).message)
    if (!match) {
      return undefined
    }
    const rejected = new Set(match[1].split(', '))
    const inheritedCount = this._options.inheritedExecArgv?.length ?? 0
    const inherited = execArgv.slice(0, inheritedCount)
    const requested = execArgv.slice(inheritedCount)
    if (
      requested.some((arg) => rejected.has(arg)) ||
      [...rejected].some((flag) => !inherited.includes(flag))
    ) {
      return undefined
    }
    const kept: string[] = []
    for (let i = 0; i < inherited.length; i++) {
      if (!rejected.has(inherited[i])) {
        kept.push(inherited[i])
      } else if (
        !inherited[i].includes('=') &&
        i + 1 < inherited.length &&
        !inherited[i + 1].startsWith('-')
      ) {
        // `--flag value`: drop the value too.
        i++
      }
    }
    return [...kept, ...requested]
  }

  /** Spawn a new worker process/thread and register it with the pool. */
  private _spawnWorker(slot?: number): PoolWorker {
    const {
      workerPath,
      enableWorkerThreads,
      forkOptions,
      forkServer,
      setupArgs,
    } = this._options
    if (slot === undefined) {
      const occupied = new Set(
        [...this._allWorkers].map((worker) => worker.slot)
      )
      slot = 0
      while (occupied.has(slot)) slot++
    }

    let proc: ChildProcess | ForkServerWorkerProcess | NodeWorker

    if (enableWorkerThreads) {
      const threadChildPath = path.resolve(__dirname, 'worker-thread-child.js')
      proc = this._createThread(threadChildPath)
    } else {
      const processChildPath = path.resolve(
        __dirname,
        'worker-process-child.js'
      )
      const spawnOptions = {
        cwd: process.cwd(),
        env: {
          ...process.env,
          // Opting into the OOM killer bias takes `forkOptions.env`; it's
          // never inherited from the parent's environment (see `oom-score.ts`).
          [WORKER_OOM_SCORE_ADJ_ENV]: undefined,
          ...(forkOptions?.env as NodeJS.ProcessEnv),
        },
        execArgv:
          forkOptions?.execArgv ??
          process.execArgv.filter((arg) => !/^--(debug|inspect)/.test(arg)),
      }
      proc = forkServer?.isAvailable
        ? forkServer.spawn(processChildPath, spawnOptions)
        : fork(processChildPath, [], { ...spawnOptions, silent: true })
    }

    const handle = new WorkerHandle(proc)

    const worker: PoolWorker = {
      slot,
      process: proc,
      handle,
      activeRequests: new Map(),
      state: WorkerState.BOOTING,
      lastActivity: Date.now(),
    }

    // Pipe stdout/stderr from the child into the pool-level streams
    const stdout = handle.getOutputStream('stdout')
    const stderr = handle.getOutputStream('stderr')
    if (stdout) {
      stdout.pipe(this._stdout, { end: false })
    }
    if (stderr) {
      stderr.pipe(this._stderr, { end: false })
    }

    // Handle IPC messages from child
    handle.onMessage((message: ParentMessage) => {
      this._handleMessage(worker, message)
    })

    // Handle unexpected exits (crashes, signals)
    handle.onExit((code: number | null, signal: string | null) => {
      this._handleExit(worker, code, signal)
    })

    // Handle spawn/communication errors so they don't become unhandled
    // 'error' events. Common causes: ENOMEM, EMFILE, invalid execPath.
    handle.onError((error: Error) => {
      if (enableWorkerThreads) {
        // A worker thread emits 'error' for an uncaught exception (e.g. thrown
        // from a timer) and then exits, so it's a crash: the 'exit' handler
        // rejects its calls with WorkerExitError and replaces it, like for a
        // crashed child process. Unlike a child process, Node.js doesn't print
        // the exception for a thread, so print it like a crashing process
        // would (not once the pool is shutting it down, since the pool's
        // stderr may already have ended).
        if (worker.state !== WorkerState.SHUTTING_DOWN) {
          this._stderr.write(
            `${error instanceof Error && error.stack ? error.stack : String(error)}\n`
          )
        }
        return
      }
      this._handleSpawnError(worker, error)
    })

    // Send INITIALIZE message so the child knows which module to load
    handle.send([
      CHILD_MESSAGE_INITIALIZE,
      workerPath,
      setupArgs ?? [],
    ] satisfies ChildMessageInitialize)

    this._allWorkers.add(worker)
    this._bootingCount++
    return worker
  }

  // ---------------------------------------------------------------------------
  // Internal: request dispatch
  // ---------------------------------------------------------------------------

  /** Assign a unique request ID, store the promise callbacks, and send a CALL message to the worker */
  private _sendCall(
    worker: PoolWorker,
    method: string,
    args: unknown[],
    resolve: (value: unknown) => void,
    reject: (error: unknown) => void
  ): number {
    const requestId = this._nextRequestId++
    worker.activeRequests.set(requestId, { method, resolve, reject })
    this._reportActivity(worker)
    // If this worker is now at capacity, remove it from the available set
    if (worker.activeRequests.size >= this._options.concurrencyPerWorker) {
      this._availableWorkers.delete(worker)
    }
    // worker_threads uses structured clone which rejects non-serializable
    // values (e.g. functions). JSON round-trip strips them, matching the
    // child_process JSON serialization behaviour. Callers that need structured
    // clone semantics (e.g. SharedArrayBuffer) opt out via `sanitizeArgs`.
    // TODO: Remove once callers stop passing functions in args.
    try {
      const sanitizedArgs =
        this._options.enableWorkerThreads && this._options.sanitizeArgs
          ? JSON.parse(JSON.stringify(args))
          : args
      worker.handle.send([CHILD_MESSAGE_CALL, requestId, method, sanitizedArgs])
    } catch (error) {
      // The args could not be serialized (e.g. circular data, BigInt, or a
      // DataCloneError from structured clone), so the call never reached the
      // worker. Release its concurrency slot and reject only this call; the
      // worker itself is still healthy. This runs synchronously inside queue
      // draining, so it must not throw.
      worker.activeRequests.delete(requestId)
      if (
        worker.state === WorkerState.RUNNING &&
        worker.activeRequests.size < this._options.concurrencyPerWorker
      ) {
        this._availableWorkers.add(worker)
      }
      reject(error)
    }
    return requestId
  }

  // ---------------------------------------------------------------------------
  // Internal: message handling
  // ---------------------------------------------------------------------------

  /** Route an incoming IPC message from a worker to the appropriate handler (OK, CLIENT_ERROR, SETUP_ERROR, CUSTOM, READY, LOAD_ERROR) */
  private _handleMessage(worker: PoolWorker, message: ParentMessage): void {
    switch (message[0]) {
      case PARENT_MESSAGE_OK: {
        this._reportActivity(worker)
        const requestId = message[1]
        const result = message[2]
        const pending = worker.activeRequests.get(requestId)
        if (pending) {
          worker.activeRequests.delete(requestId)
          this._markAvailableIfRunning(worker)
          pending.resolve(result)
          // Drain (not just dequeue one): a dequeued task whose args fail to
          // serialize is rejected without occupying the freed slot, so the
          // next queued task must still be offered to this worker.
          this._drainQueue(worker)
        }
        break
      }
      case PARENT_MESSAGE_CLIENT_ERROR: {
        this._reportActivity(worker)
        const requestId = message[1]
        const error = this._deserializeError(message)
        const pending = worker.activeRequests.get(requestId)
        if (pending) {
          worker.activeRequests.delete(requestId)
          this._markAvailableIfRunning(worker)
          pending.reject(error)
          this._drainQueue(worker)
        }
        break
      }
      case PARENT_MESSAGE_SETUP_ERROR: {
        this._reportActivity(worker)
        const error = new Error('Error when calling setup: ' + message[2])
        setErrorType(error, message[1])
        error.stack = message[3]
        // setup() threw, but require() already ran — main is set and the worker
        // can still handle CALLs. Reject any active requests, then transition to
        // RUNNING so queued tasks are dispatched to this (now available) worker.
        this._rejectActiveRequests(worker, error)
        if (worker.state === WorkerState.BOOTING) {
          worker.state = WorkerState.RUNNING
          this._bootingCount--
          this._onWorkerReady(worker)
        }
        break
      }
      case PARENT_MESSAGE_CUSTOM: {
        this._reportActivity(worker)
        this._options.onCustomMessage?.(message[1])
        break
      }
      case PARENT_MESSAGE_READY: {
        this._reportActivity(worker)
        worker.state = WorkerState.RUNNING
        this._bootingCount--
        this._consecutiveBootFailures = 0
        this._onWorkerReady(worker)
        break
      }
      case PARENT_MESSAGE_LOAD_ERROR: {
        this._handleLoadError(worker, message)
        break
      }
      default:
        break
    }
  }

  /**
   * Reconstruct an Error from a CLIENT_ERROR message.
   * If the child sent errorProperties (extra fields like `code`), they are
   * copied onto the error instance, and its `cause` is recreated. A thrown
   * non-object value (e.g. a string) is passed through as-is.
   */
  private _deserializeError(
    message: Extract<
      ParentMessage,
      [typeof PARENT_MESSAGE_CLIENT_ERROR, ...any]
    >
  ): unknown {
    const [
      ,
      ,
      errorName,
      errorMessage,
      errorStack,
      errorProperties,
      cause,
      errorNameProperty,
    ] = message

    if (errorProperties === null || typeof errorProperties !== 'object') {
      // e.g. `throw 'message'`: the child sends the value itself.
      return errorProperties
    }

    const error = createError(errorName, errorMessage)
    setErrorType(error, errorName)
    error.stack = errorStack

    // Copy extra properties (e.g. `code`, `digest`) onto the error
    Object.assign(error, errorProperties)
    // JSON (child processes) sends a missing name as `null`.
    if (typeof errorNameProperty === 'string') {
      setErrorName(error, errorNameProperty)
    }
    // JSON (child processes) sends a missing cause as `null`; a `null` cause
    // itself is sent as `{ value: null }`.
    if (cause != null) {
      setErrorCause(error, cause)
    }

    return error
  }

  // ---------------------------------------------------------------------------
  // Internal: exit and error handling
  // ---------------------------------------------------------------------------

  /**
   * Handle a worker exit. During graceful shutdown, just reject lingering
   * requests. Otherwise, reject in-flight requests with WorkerExitError,
   * remove the worker, and drain queued tasks to remaining workers.
   */
  private _handleExit(
    worker: PoolWorker,
    code: number | null,
    signal: string | null
  ): void {
    const wasBooting = worker.state === WorkerState.BOOTING
    if (wasBooting) {
      this._bootingCount--
    }

    // During graceful shutdown, exit is expected — reject any lingering
    // in-flight requests that the child didn't respond to before exiting.
    if (worker.state === WorkerState.SHUTTING_DOWN) {
      this._rejectActiveRequests(
        worker,
        new Error('Worker exited during shutdown')
      )
      return
    }

    // Notify the caller about the unexpected exit
    this._options.onWorkerExit?.(code, signal)

    // A SIGKILL here didn't come from the pool (the pool marks the workers
    // it kills as SHUTTING_DOWN), unless the fork server that spawned the
    // worker killed it (e.g. because the fork server was lost); that's
    // handled like a crash. The caller may hold back queued calls, so they
    // don't start new workers while memory is still short.
    const killedByPool =
      signal === 'SIGKILL' && worker.handle.killedByForkServer
    if (signal === 'SIGKILL' && !killedByPool) {
      const until = this._options.onExternalKill?.({
        code,
        signal,
        methods: [...worker.activeRequests.values()].map(
          ({ method }) => method
        ),
      })
      if (until) this._pauseUntil(until)
    }

    // Reject all in-flight requests and remove from pool
    const error = new WorkerExitError(code, signal, undefined, { killedByPool })
    this._rejectActiveRequests(worker, error)

    this._allWorkers.delete(worker)
    this._availableWorkers.delete(worker)

    if (wasBooting) {
      this._handleBootFailure(worker.slot, error)
    } else if (!this._ending) {
      // Tasks are only queued while no worker is available, so queued tasks
      // need a new worker.
      this._spawnForQueuedTasks()
    }
  }

  /**
   * A worker exited or timed out before PARENT_MESSAGE_READY. A booting
   * worker has no requests yet, so the calls waiting for it are still queued.
   * Replace it, up to MAX_CONSECUTIVE_BOOT_FAILURES times in a row. After
   * that, reject calls pinned to the failed slot. When another worker is
   * still alive, other pinned slots can boot and unpinned calls wait for an
   * existing worker. When none is left, reject the rest of the queue.
   */
  private _handleBootFailure(slot: number, error: Error): void {
    this._consecutiveBootFailures++
    if (this._ending) {
      return
    }
    if (this._consecutiveBootFailures < MAX_CONSECUTIVE_BOOT_FAILURES) {
      this._spawnForQueuedTasks()
      return
    }
    this._rejectQueuedSlot(slot, error)
    if (this._allWorkers.size === 0) {
      // Give a later dispatch (e.g. a retry) a fresh budget.
      this._consecutiveBootFailures = 0
      this._rejectQueueIfNoWorkers(error)
    } else {
      this._spawnForQueuedTasks('pinned')
    }
  }

  /**
   * Handle a worker whose module failed to load (require() threw). Unlike a
   * setup() failure the worker can't serve any CALL, so reject its in-flight
   * requests with the load error, then remove and kill the worker. Queued
   * tasks are rejected too if no other worker is left to run them. Its exit
   * is expected: it isn't reported via onWorkerExit. Calls pinned to the
   * failed slot are rejected, while queued calls for other slots can boot.
   */
  private _handleLoadError(
    worker: PoolWorker,
    message: Extract<ParentMessage, [typeof PARENT_MESSAGE_LOAD_ERROR, ...any]>
  ): void {
    const [, errorName, errorMessage, errorStack] = message
    const error = new Error('Error when loading worker module: ' + errorMessage)
    setErrorType(error, errorName)
    error.stack = errorStack

    if (worker.state === WorkerState.BOOTING) {
      this._bootingCount--
    }
    // SHUTTING_DOWN makes _handleExit treat the upcoming exit as expected
    worker.state = WorkerState.SHUTTING_DOWN
    this._allWorkers.delete(worker)
    this._availableWorkers.delete(worker)

    this._rejectActiveRequests(worker, error)
    this._rejectQueuedSlot(worker.slot, error)
    this._rejectQueueIfNoWorkers(error)

    worker.handle.forceKill()
    this._spawnForQueuedTasks('pinned')
  }

  /**
   * Handle errors on the child process itself (e.g. ENOMEM, EMFILE, failed
   * to spawn). These are distinct from errors thrown by worker code.
   * Rejects in-flight requests, then removes and kills the worker. Its exit
   * is expected: it isn't reported via onWorkerExit or respawned, since the
   * error likely indicates a system-level problem that would affect new
   * workers too. Fail queued calls for this slot and allow other pinned slots
   * to boot if the pool still has a worker.
   */
  private _handleSpawnError(worker: PoolWorker, error: Error): void {
    if (worker.state === WorkerState.SHUTTING_DOWN) {
      return
    }
    this._rejectActiveRequests(worker, error)

    // Remove the failed worker from the pool and fix the booting count so
    // _canSpawnWorker() doesn't permanently see a phantom worker.
    if (worker.state === WorkerState.BOOTING) {
      this._bootingCount--
    }
    // SHUTTING_DOWN makes _handleExit treat a following exit as expected, so
    // it doesn't decrement _bootingCount again or call onWorkerExit.
    worker.state = WorkerState.SHUTTING_DOWN
    this._allWorkers.delete(worker)
    this._availableWorkers.delete(worker)

    this._rejectQueuedSlot(worker.slot, error)
    this._rejectQueueIfNoWorkers(error)

    worker.handle.forceKill()
    this._spawnForQueuedTasks('pinned')
  }

  /** Calls pinned to a failed slot cannot be served by its siblings. */
  private _rejectQueuedSlot(slot: number, error: unknown): void {
    this._taskQueue = this._taskQueue.filter((task) => {
      if (task.slot !== slot) return true
      task.reject(error)
      return false
    })
  }

  /** Reject all queued tasks with `error` when no worker is left to run them */
  private _rejectQueueIfNoWorkers(error: Error): void {
    if (this._allWorkers.size > 0) {
      return
    }
    for (const task of this._taskQueue) {
      task.reject(error)
    }
    this._taskQueue = []
  }

  // ---------------------------------------------------------------------------
  // Internal: task queue
  // ---------------------------------------------------------------------------

  /**
   * Hold back queued calls until `until` settles, then dispatch them to
   * available workers and spawn workers for the rest.
   */
  private _pauseUntil(until: Promise<unknown>): void {
    const token = ++this._pauseToken
    this._paused = true
    const resume = () => {
      // A later kill paused the pool again; that one resumes it.
      if (token !== this._pauseToken) return
      this._paused = false
      if (this._ending) return
      for (const worker of this._availableWorkers) {
        this._drainQueue(worker)
      }
      this._spawnForQueuedTasks()
    }
    until.then(resume, resume)
  }

  /** Drain queued tasks first, then use any remaining capacity for probes. */
  private _drainQueue(worker: PoolWorker): void {
    while (
      !this._paused &&
      this._taskQueue.length > 0 &&
      worker.state === WorkerState.RUNNING &&
      worker.activeRequests.size < this._options.concurrencyPerWorker
    ) {
      const index = this._taskQueue.findIndex(
        (task) => task.slot === undefined || task.slot === worker.slot
      )
      if (index === -1) break
      const [task] = this._taskQueue.splice(index, 1)
      this._sendCall(worker, task.method, task.args, task.resolve, task.reject)
    }
    if (this._availableWorkers.has(worker)) {
      worker.availabilityWaiters?.forEach((onAvailable) => onAvailable())
    }
  }

  // ---------------------------------------------------------------------------
  // Internal: booting management
  // ---------------------------------------------------------------------------

  /** Whether the pool has capacity to spawn another worker (under both maxWorkers and maxBootingWorkers limits) */
  private _canSpawnWorker(): boolean {
    return (
      this._allWorkers.size < this._options.maxWorkers &&
      this._bootingCount < this._options.maxBootingWorkers
    )
  }

  /**
   * Called when a worker transitions from booting to ready.
   * Adds it to the available set, drains queued tasks into it, then spawns
   * additional workers for remaining queued tasks (now that a booting slot freed up).
   */
  private _onWorkerReady(worker: PoolWorker): void {
    this._availableWorkers.add(worker)
    this._drainQueue(worker)
    this._spawnForQueuedTasks()
  }

  /**
   * Spawn new workers for queued tasks, respecting both maxWorkers and
   * maxBootingWorkers limits. Workers start in booting state; queued tasks
   * will be dispatched to them once they send PARENT_MESSAGE_READY.
   */
  private _spawnForQueuedTasks(mode: 'all' | 'pinned' = 'all'): void {
    while (
      !this._paused &&
      this._taskQueue.length > 0 &&
      !this._ending &&
      this._canSpawnWorker()
    ) {
      const task = this._taskQueue.find(
        ({ slot }) =>
          (mode === 'all' || slot !== undefined) && !this._hasWorkerInSlot(slot)
      )
      if (!task) return
      try {
        this._spawnWorker(task.slot)
      } catch (err) {
        // The worker can't be created (e.g. a worker thread rejected its
        // flags), and retrying would fail the same way.
        if (task.slot !== undefined) {
          this._rejectQueuedSlot(task.slot, err)
          continue
        }
        if (this._allWorkers.size === 0) {
          for (const queuedTask of this._taskQueue.splice(0)) {
            queuedTask.reject(err)
          }
        }
        return
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Internal: timeout handling
  // ---------------------------------------------------------------------------

  /** Update a worker's activity timestamp and notify the caller */
  private _reportActivity(worker: PoolWorker): void {
    worker.lastActivity = Date.now()
    this._options.onActivity?.()
  }

  /**
   * Periodic check for workers that have timed out. A RUNNING worker is
   * considered timed out when it has in-flight requests and hasn't reported
   * activity within the configured timeout window. A BOOTING worker is
   * considered timed out when it hasn't sent PARENT_MESSAGE_READY within
   * the same window (e.g. a hung setup()). Only the affected worker is
   * killed and replaced — other workers are unaffected.
   */
  private _checkTimeouts(): void {
    const { timeout } = this._options
    if (!timeout || this._ending) return

    const now = Date.now()
    for (const worker of this._allWorkers) {
      if (now - worker.lastActivity < timeout) continue

      if (
        worker.state === WorkerState.RUNNING &&
        worker.activeRequests.size > 0
      ) {
        this._handleWorkerTimeout(worker)
      } else if (worker.state === WorkerState.BOOTING) {
        this._handleWorkerTimeout(worker)
      }
    }
  }

  /**
   * Kill a single worker that has timed out. Rejects its in-flight requests,
   * removes it from the pool, and spawns replacements for any queued tasks.
   */
  private _handleWorkerTimeout(worker: PoolWorker): void {
    const wasBooting = worker.state === WorkerState.BOOTING
    if (wasBooting) {
      this._bootingCount--
    }
    worker.state = WorkerState.SHUTTING_DOWN
    const error = new Error('Worker timed out')
    this._rejectActiveRequests(worker, error)
    this._availableWorkers.delete(worker)
    this._allWorkers.delete(worker)

    // Notify the caller about the timeout-induced kill
    this._options.onWorkerExit?.(null, 'SIGKILL')

    worker.handle.forceKill()

    if (wasBooting) {
      // A worker that hangs while booting (e.g. in setup()) likely hangs again.
      this._handleBootFailure(
        worker.slot,
        new WorkerExitError(null, 'SIGKILL', undefined, { killedByPool: true })
      )
    } else {
      // Spawn replacement workers for any queued tasks
      this._spawnForQueuedTasks()
    }
  }

  /** Stop the timeout check interval */
  private _clearTimeoutInterval(): void {
    if (this._timeoutInterval) {
      clearInterval(this._timeoutInterval)
      this._timeoutInterval = null
    }
  }

  // ---------------------------------------------------------------------------
  // Internal: helpers
  // ---------------------------------------------------------------------------

  /** Add a worker to the available set if it is RUNNING and has capacity */
  private _markAvailableIfRunning(worker: PoolWorker): void {
    if (
      worker.state === WorkerState.RUNNING &&
      worker.activeRequests.size < this._options.concurrencyPerWorker
    ) {
      this._availableWorkers.add(worker)
    }
  }

  /** Reject all in-flight requests on a worker and clear the map */
  private _rejectActiveRequests(worker: PoolWorker, error: Error): void {
    for (const [, pending] of worker.activeRequests) {
      pending.reject(error)
    }
    worker.activeRequests.clear()
  }
}
