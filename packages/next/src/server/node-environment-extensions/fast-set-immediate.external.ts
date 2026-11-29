import { promisify } from 'node:util'
import { InvariantError } from '../../shared/lib/invariant-error'
import {
  bindSnapshot,
  getOrCreateGlobalAsyncLocalStorage,
} from '../app-render/async-local-storage'
import * as FastTasks from '../app-render/fast-tasks/fast-tasks.external'
import * as IntrusiveQueue from '../app-render/fast-tasks/intrusive-queue'

type FastSetImmediateOriginals = {
  setImmediate: typeof globalThis.setImmediate
  clearImmediate: typeof globalThis.clearImmediate
}

const FAST_SET_IMMEDIATE_ORIGINALS_KEY = Symbol.for(
  'next.fast-set-immediate.originals'
)

type GlobalThisWithState = typeof globalThis & {
  [FAST_SET_IMMEDIATE_ORIGINALS_KEY]?: FastSetImmediateOriginals
}

// Re-evaluations in dev should always use the same base/original functions.
const originals = ((globalThis as GlobalThisWithState)[
  FAST_SET_IMMEDIATE_ORIGINALS_KEY
] ??
  ((globalThis as GlobalThisWithState)[FAST_SET_IMMEDIATE_ORIGINALS_KEY] = {
    setImmediate: globalThis.setImmediate,
    clearImmediate: globalThis.clearImmediate,
  })) as FastSetImmediateOriginals

let wasEnabledAtLeastOnce = false

const originalSetImmediate = originals.setImmediate
const originalClearImmediate = originals.clearImmediate
const originalSetImmediatePromisify: (typeof setImmediate)['__promisify__'] =
  typeof originalSetImmediate === 'function'
    ? // @ts-expect-error: the types for `promisify.custom` are strange
      originalSetImmediate[promisify.custom]
    : // if setImmediate is not defined, we must be in the edge runtime,
      // and won't ever enable the patch, so this can be a dummy value
      undefined!

export { originalSetImmediate as unpatchedSetImmediate }

function install() {
  if (process.env.NEXT_RUNTIME === 'edge') {
    // Nothing to patch. The exported functions all error if used in the edge runtime,
    // so we're not going to violate any assumptions by not patching.
    return
  } else {
    debug?.('fast-set-immediate :: installing fast setImmediate patch')

    const nodeTimers = require('node:timers') as typeof import('node:timers')
    globalThis.setImmediate = nodeTimers.setImmediate =
      // Workaround for missing __promisify__ which is not a real property
      patchedSetImmediate as unknown as typeof setImmediate
    globalThis.clearImmediate = nodeTimers.clearImmediate =
      patchedClearImmediate

    const nodeTimersPromises =
      require('node:timers/promises') as typeof import('node:timers/promises')
    nodeTimersPromises.setImmediate =
      patchedSetImmediatePromise as typeof import('node:timers/promises').setImmediate
  }
}

/**
 * **WARNING: This function changes the usual behavior of the event loop!**
 * **Be VERY careful about where you call it.**
 *
 * Starts capturing calls to `setImmediate` to run them as "fast immediates".
 * All calls captured in this way will be executed after the current task
 * (after callbacks from `process.nextTick()` and microtasks, including the ones that they schedule in turn).
 * This function needs to be called again in each task that needs the
 * "fast immediates" behavior.
 *
 * ### Motivation
 *
 * We don't want `setImmediate` to be considered IO in Cache Components.
 * To achieve this in a staged (pre)render, we want to allow immediates scheduled
 * in stage N to run before stage N+1.
 * Since we schedule stages using sequential `setTimeout`, this isn't possible without
 * intercepting `setImmediate` and doing the scheduling on our own.
 * We refer to this as a "fast immediate".
 *
 * Notably, this affects React's `scheduleWork` in render, which uses `setImmediate`.
 * This is desirable -- if async work was scheduled during a stage, then it should
 * get to run before we finish that stage.
 *
 * ### Example
 *
 * ```ts
 * setTimeout(() => {
 *   runPendingImmediatesAfterCurrentTask()
 *   console.log("timeout 1")
 *   setImmediate(() => {
 *     console.log("immediate!!!")
 *   })
 * })
 * setTimeout(() => {
 *   console.log("timeout 2")
 * })
 * ```
 * will print
 *
 * ```
 * timeout 1
 * immediate!!!
 * timeout 2
 * ```
 *
 * instead of the usual order
 * ```
 * timeout 1
 * timeout 2
 * immediate!!!
 * ```
 * > **NOTE**
 * > The above is *most common* order, but it's not guaranteed.
 * > Under some circumstances (e.g. when the event loop is blocked on CPU work),
 * > Node will reorder things and run the immediate before timeout 2.
 * > So, in a sense, we're just making this reordering happen consistently.
 *
 * Recursive `setImmediate` calls will also be executed as "fast immediates".
 * If multiple immediates were scheduled, `process.nextTick()` (and associated microtasks)
 * will be allowed to execute between them.
 * See the unit tests for more examples.
 * */
export function DANGEROUSLY_runPendingImmediatesAfterCurrentTask() {
  if (process.env.NEXT_RUNTIME === 'edge') {
    throw new InvariantError(
      'DANGEROUSLY_runPendingImmediatesAfterCurrentTask cannot be called in the edge runtime'
    )
  } else {
    startCapturingImmediates()
  }
}

const StateTag = Symbol.for('next.fast-set-immediate.StateTag')

type State = {
  [StateTag]: true
  isCapturing: boolean
  queue: IntrusiveQueue.Queue<ImmediateTask>
}

type ImmediateTask = {
  _prev: ImmediateTask | null
  _next: ImmediateTask | null

  callback: (...args: any[]) => any
  args: any[] | null
  immediateObject: NextImmediate
}

type Scheduler = FastTasks.Scheduler<ImmediateTask, State>
const SchedulerImpl = FastTasks.defineScheduler<ImmediateTask, State>(
  getNextTaskForScheduler,
  executeImmediateTask,
  onSchedulerEnd,
  onSchedulerBail
)

function startCapturingImmediates(): Scheduler {
  debug?.('fast-set-immediate :: immediate capture was requested')

  const state: State = {
    [StateTag]: true,
    isCapturing: false,
    queue: IntrusiveQueue.create<ImmediateTask>(),
  }

  const scheduler = SchedulerImpl.startSchedulerInNativeTask(state)

  wasEnabledAtLeastOnce = true
  state.isCapturing = true

  return scheduler
}

function scheduleImmediateTask(
  scheduler: Scheduler,
  immediateTask: ImmediateTask
) {
  const { queue } = scheduler.ownerState
  IntrusiveQueue.push(queue, immediateTask)
}

function cancelImmediateTask(
  scheduler: Scheduler,
  immediateTask: ImmediateTask
) {
  const { queue } = scheduler.ownerState
  IntrusiveQueue.remove(queue, immediateTask)
}

function getNextTaskForScheduler(state: State): ImmediateTask | null {
  const { queue } = state
  const node = IntrusiveQueue.takeNext(queue)
  if (node === null) {
    return null
  }
  return node
}

function executeImmediateTask(_state: State, immediateTask: ImmediateTask) {
  const { callback, args, immediateObject } = immediateTask

  detachFromImmediateTask(immediateObject)

  // Avoid holding references to anything in the task
  immediateTask.immediateObject = null!
  immediateTask.callback = noop
  immediateTask.args = null
  // _prev and _next were cleared when this task was popped from the queue

  if (args !== null) {
    callback.apply(null, args)
  } else {
    callback()
  }
}

function noop() {}

function onSchedulerEnd(state: State): FastTasks.OnEnd {
  state.isCapturing = false
  return FastTasks.OnEnd.Finish
}

function onSchedulerBail(
  state: State,
  _currentTask: ImmediateTask | null,
  _error: unknown
) {
  state.isCapturing = false

  const { queue } = state
  while (true) {
    const node = IntrusiveQueue.takeNext(queue)
    if (node === null) {
      break
    }
    scheduleQueuedImmediateAsNativeImmediate(node)
  }
}

function bail(scheduler: Scheduler, error: Error) {
  FastTasks.bail(scheduler, error)
}

function getCurrentScheduler(): Scheduler | null {
  const scheduler = FastTasks.getCurrentScheduler()
  if (scheduler === null) {
    return null
  }
  const state = scheduler.ownerState
  if (
    !(
      state &&
      typeof state === 'object' &&
      StateTag in state &&
      state[StateTag]
    )
  ) {
    throw new InvariantError('Unexpected alternative scheduler installed')
  }
  return scheduler as Scheduler
}

/**
 * This should always be called a task after `DANGEROUSLY_runPendingImmediatesAfterCurrentTask`
 * to make sure that everything executed as expected and we're not left in an inconsistent state.
 * Ideally, this wouldn't be necessary, but we're not in control of the event loop
 * and need to guard against unexpected behaviors not forseen in this implementation,
 * so we have to be defensive.
 */
export function expectNoPendingImmediates() {
  if (process.env.NEXT_RUNTIME === 'edge') {
    throw new InvariantError(
      'expectNoPendingImmediates cannot be called in the edge runtime'
    )
  } else {
    FastTasks.expectNoPendingTasks()
  }
}

function scheduleQueuedImmediateAsNativeImmediate(
  immediateTask: ImmediateTask
) {
  const { callback, args, immediateObject } = immediateTask

  const hasRef = immediateObject[INTERNALS].hasRef

  const nativeImmediate =
    args !== null
      ? originalSetImmediate(callback, ...args)
      : originalSetImmediate(callback)

  if (!hasRef) {
    nativeImmediate.unref()
  }

  // Make our fake immediate object proxy all relevant operations
  // (clearing, ref(), unref(), hasRef()) to the actual native immediate.
  proxyQueuedImmediateToNativeImmediate(immediateObject, nativeImmediate)
}

//========================================================

const immediateAsyncStorage =
  getOrCreateGlobalAsyncLocalStorage<ImmediateTracker>(
    'immediate-async-storage'
  )

/**
 * Run a callback and its async work with this native-immediate tracker.
 */
export function runWithNativeImmediateTracking<TArgs extends any[], TResult>(
  tracker: ImmediateTracker,
  callback: (...args: TArgs) => TResult,
  ...args: TArgs
): TResult {
  return immediateAsyncStorage.run(tracker, callback, ...args)
}

/**
 * Tracks native immediates for one render's async scope without changing their
 * scheduling.
 *
 * A sentinel notifies idle subscribers after the last tracked immediate and its
 * microtasks and nextTicks finish. New native immediates postpone notification.
 *
 * Subscribers can cancel their wait without stopping tracking. Tracking
 * continues between subscriptions, including when asynchronous cache reads
 * resume the render.
 */
export class ImmediateTracker {
  private sentinel: NodeJS.Immediate | null = null
  private needsAnotherCheck = false
  private listeners = new Set<() => void>()

  hasPendingImmediates(): boolean {
    return this.sentinel !== null
  }

  /**
   * Calls `callback` asynchronously in a native immediate, even when no
   * immediates are pending. The callback runs in the subscriber's async
   * context. The returned function cancels the subscription without stopping
   * tracking.
   */
  onIdle(callback: () => void): () => void {
    const listeners = this.listeners
    const listener = bindSnapshot(callback)
    listeners.add(listener)
    if (this.sentinel === null) {
      this.scheduleIdleCheck()
    } else {
      this.sentinel.ref()
    }
    return () => {
      listeners.delete(listener)
      if (this.listeners.size === 0) {
        this.sentinel?.unref()
      }
    }
  }

  scheduleIdleCheck(): void {
    if (this.sentinel !== null) {
      // New immediates are queued after the pending sentinel. Record that
      // `checkForIdle` must check again before notifying subscribers. Further
      // scheduling calls reuse this flag and the pending sentinel.
      //
      // Node's uncaught-exception recovery can also reach this branch:
      //
      // 1. We queue immediate `A`, then sentinel `S`: `[A, S]`.
      // 2. `A` throws and interrupts Node's immediate-processing loop,
      //    leaving `S` first in Node's outstanding IntrusiveQueue.
      // queue, 3. An uncaughtException handler handles the error, so Node continues.
      // 4. Node calls `timers.setImmediate(noop)` for another immediate cycle.
      // 5. Our patch runs before async-context cleanup and sees `A`'s tracker.
      // 6. The tracker finds `S` still pending.
      //
      // Node schedules this no-op after any handled uncaught exception so
      // pending ticks get another chance to run. After exception handling
      // returns, Node's C++ dispatcher retries the outstanding queue in the
      // same check phase, before the no-op runs.
      //
      // On Node 20, clearing `S` here leaves the outstanding queue's head
      // pointing to a destroyed immediate. When Node retries the queue, it
      // tries to skip the cleared entry through its predecessor. The first
      // entry has no predecessor, so recovery throws another exception. Keep
      // `S` queued and record that another check is needed instead.
      this.needsAnotherCheck = true
      return
    }

    this.sentinel = originalSetImmediate(this.checkForIdle)
    if (this.listeners.size === 0) {
      this.sentinel.unref()
    }
  }

  private checkForIdle = () => {
    this.sentinel = null
    if (this.needsAnotherCheck) {
      // Schedule the next check after the immediates queued since this
      // sentinel. Their callbacks and microtasks/nextTicks can then run before
      // we notify idle subscribers. A synchronous burst shares this next check.
      this.needsAnotherCheck = false
      this.scheduleIdleCheck()
      return
    }
    const listeners = this.listeners
    this.listeners = new Set()
    for (const callback of listeners) {
      listeners.delete(callback)
      callback()
    }
  }
}

//========================================================

function patchedSetImmediate<TArgs extends any[]>(
  callback: (...args: TArgs) => void,
  ...args: TArgs
): NodeJS.Immediate
function patchedSetImmediate(callback: (args: void) => void): NodeJS.Immediate
function patchedSetImmediate(): NodeJS.Immediate {
  const scheduler = getCurrentScheduler()
  if (scheduler === null || !scheduler.ownerState.isCapturing) {
    const immediate = originalSetImmediate.apply(
      null,
      // @ts-expect-error: this is valid, but typescript doesn't get it
      arguments
    )
    immediateAsyncStorage.getStore()?.scheduleIdleCheck()
    return immediate
  }

  if (arguments.length === 0 || typeof arguments[0] !== 'function') {
    // Let the original setImmediate error for invalid arguments
    // so that we don't have to mirror the error message.
    originalSetImmediate.apply(
      null,
      // @ts-expect-error: explicitly passing arguments that we know are invalid
      arguments
    )

    // We expect the above call to throw. If it didn't, something's broken.
    bail(
      scheduler,
      new InvariantError('Expected setImmediate to reject invalid arguments')
    )
  }

  const callback: (...args: any[]) => any = arguments[0]
  const args: any[] | null =
    arguments.length > 1 ? Array.prototype.slice.call(arguments, 1) : null

  // Normally, Node would capture and propagate the async context to the task.
  // We'll be running it on our own queue, so we need to propagate it ourselves.
  const callbackWithAsyncContext = bindSnapshot(callback)

  const immediateObject = new NextImmediate()

  const immediateTask: ImmediateTask = {
    _prev: null,
    _next: null,
    callback: callbackWithAsyncContext,
    args,
    immediateObject,
  }
  scheduleImmediateTask(scheduler, immediateTask)

  attachToImmediateTask(immediateObject, scheduler, immediateTask)

  return immediateObject
}

function patchedSetImmediatePromise<T = void>(
  value: T,
  options?: import('node:timers').TimerOptions
): Promise<T> {
  const scheduler = getCurrentScheduler()
  if (scheduler === null || !scheduler.ownerState.isCapturing) {
    const promise = originalSetImmediatePromisify(value, options)
    immediateAsyncStorage.getStore()?.scheduleIdleCheck()
    return promise
  }

  return new Promise<T>((resolve, reject) => {
    // The abort signal makes the promise reject.
    // If it is already aborted, we reject immediately.
    const signal = options?.signal
    if (signal && signal.aborted) {
      return reject(signal.reason)
    }

    const immediate = patchedSetImmediate(resolve, value)

    // Unref-ing only really has an observable effect if we bail out to a native immediate,
    // but we do it for completeness
    if (options?.ref === false) {
      immediate.unref()
    }

    if (signal) {
      signal.addEventListener(
        'abort',
        () => {
          patchedClearImmediate(immediate)
          reject(signal.reason)
        },
        { once: true }
      )
    }
  })
}

patchedSetImmediate[promisify.custom] = patchedSetImmediatePromise

const patchedClearImmediate = (
  immediateObject: NodeJS.Immediate | undefined
) => {
  // NOTE: we defensively check for patched immediates even if we're not
  // currently capturing immediates, because the objects returned from
  // the patched setImmediate can be kept around for arbitrarily long.
  // As an optimization, we only do this if the patch was enabled at least once --
  // otherwise, no patched objects could've been created.
  if (
    wasEnabledAtLeastOnce &&
    immediateObject &&
    typeof immediateObject === 'object' &&
    INTERNALS in immediateObject
  ) {
    ;(immediateObject as NextImmediate)[Symbol.dispose]()
  } else {
    originalClearImmediate(immediateObject)
  }
}

//========================================================

const INTERNALS: unique symbol = Symbol.for('next.Immediate.internals')

type NextImmediateInternals =
  | {
      /** Stored to reflect `ref()`/`unref()` calls, but has no effect otherwise */
      hasRef: boolean
      scheduler: Scheduler | null
      immediateTask: ImmediateTask | null
      nativeImmediate: null
    }
  | {
      hasRef: null
      scheduler: null
      immediateTask: null
      nativeImmediate: NodeJS.Immediate
    }

function attachToImmediateTask(
  immediateObject: NextImmediate,
  scheduler: Scheduler,
  immediateTask: ImmediateTask
) {
  const internals = immediateObject[INTERNALS]
  internals.scheduler = scheduler
  internals.immediateTask = immediateTask
}

function detachFromImmediateTask(immediateObject: NextImmediate) {
  const internals = immediateObject[INTERNALS]
  internals.scheduler = null
  internals.immediateTask = null
}

function proxyQueuedImmediateToNativeImmediate(
  immediateObject: NextImmediate,
  nativeImmediate: NodeJS.Immediate
) {
  const internals = immediateObject[INTERNALS]
  internals.hasRef = null
  internals.scheduler = null
  internals.immediateTask = null
  internals.nativeImmediate = nativeImmediate
}

/** Makes sure that we're implementing all the public `Immediate` methods */
interface NativeImmediate extends NodeJS.Immediate {}

/** Implements a shim for the native `Immediate` class returned by `setImmediate` */
class NextImmediate implements NativeImmediate {
  [INTERNALS]: NextImmediateInternals = {
    scheduler: null,
    immediateTask: null,
    hasRef: true,
    nativeImmediate: null,
  }
  hasRef() {
    const internals = this[INTERNALS]
    if (internals.immediateTask) {
      return internals.hasRef
    } else if (internals.nativeImmediate) {
      return internals.nativeImmediate.hasRef()
    } else {
      // if we're no longer queued (cleared or executed), hasRef is always false
      return false
    }
  }
  ref() {
    const internals = this[INTERNALS]
    if (internals.immediateTask) {
      internals.hasRef = true
    } else if (internals.nativeImmediate) {
      internals.nativeImmediate.ref()
    }
    return this
  }
  unref() {
    const internals = this[INTERNALS]
    if (internals.immediateTask) {
      internals.hasRef = false
    } else if (internals.nativeImmediate) {
      internals.nativeImmediate.unref()
    }
    return this
  }

  /**
   * Node invokes `_onImmediate` when an immediate is executed:
   * https://github.com/nodejs/node/blob/42d363205715ffa5a4a6d90f4be1311487053d65/lib/internal/timers.js#L504
   * It's visible on the public types, so we want to have it here for parity, but it's a noop.
   * */
  _onImmediate() {}

  [Symbol.dispose]() {
    // This is equivalent to `clearImmediate`.
    const internals = this[INTERNALS]
    if (internals.scheduler && internals.immediateTask) {
      // this is still queued. drop it.
      const { scheduler, immediateTask } = internals
      internals.scheduler = null
      internals.immediateTask = null
      cancelImmediateTask(scheduler, immediateTask)
    } else if (internals.nativeImmediate) {
      internals.nativeImmediate[Symbol.dispose]()
    }
  }
}

// ==========================================

const debug =
  process.env.NEXT_DEBUG_IMMEDIATES !== '1'
    ? undefined
    : (...args: any[]) => {
        if (process.env.NEXT_RUNTIME === 'edge') {
          throw new InvariantError(
            'Fast setImmediate is not available in the edge runtime.'
          )
        } else {
          const { inspect } = require('node:util') as typeof import('node:util')
          const { writeFileSync } =
            require('node:fs') as typeof import('node:fs')

          let logLine =
            args
              .map((arg) =>
                typeof arg === 'string' ? arg : inspect(arg, { colors: true })
              )
              .join(' ') + '\n'

          logLine = '\x1B[2m' + logLine + '\x1B[22m' // styleText('dim', logLine)
          writeFileSync(process.stdout.fd, logLine)
        }
      }

// ==========================================

install()
