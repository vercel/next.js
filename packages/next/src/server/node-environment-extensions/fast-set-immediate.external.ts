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

//================================================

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
    const state = createState()
    SchedulerImpl.startSchedulerInNativeTask(state)
    startCapturingImmediates(state)
  }
}

export function startTaskScheduler(): Scheduler {
  if (process.env.NEXT_RUNTIME === 'edge') {
    throw new InvariantError(
      'startTaskScheduler cannot be called in the edge runtime'
    )
  } else {
    const state = createState()
    const scheduler = SchedulerImpl.startSchedulerInNativeTask(state)
    return scheduler
  }
}

export function DANGEROUSLY_startCapturingImmediatesInScheduler() {
  if (process.env.NEXT_RUNTIME === 'edge') {
    throw new InvariantError(
      'startCapturingImmediatesInScheduler cannot be called in the edge runtime'
    )
  } else {
    const currentScheduler = getCurrentScheduler()
    if (currentScheduler === null) {
      throw new InvariantError('Scheduler must be started')
    }
    const state = currentScheduler.ownerState
    startCapturingImmediates(state)
  }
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

export function expectFastTaskToBeFinished(
  scheduler: Scheduler,
  task: FastTask
) {
  if (process.env.NEXT_RUNTIME === 'edge') {
    throw new InvariantError(
      'expectFastTaskToBeFinished cannot be called in the edge runtime'
    )
  } else {
    const queue = task._owner
    if (queue) {
      FastTasks.bail(
        scheduler,
        new InvariantError(
          'Fast task should not be attached to a queue anymore'
        )
      )
    }
    const nestedQueue = task.spawnedQueue
    if (nestedQueue) {
      if (!IntrusiveQueue.isEmpty(nestedQueue)) {
        FastTasks.bail(
          scheduler,
          new InvariantError(
            'Fast task should have had its nested queue drained'
          )
        )
      }
      task.spawnedQueue = null
    }
  }
}

//===============================================

export type Scheduler = FastTasks.Scheduler<Task, State>
const SchedulerImpl = FastTasks.defineScheduler<Task, State>(
  getNextTaskForScheduler,
  executeScheduledTask,
  onSchedulerEnd,
  onSchedulerBail
)

const StateTag = Symbol.for('next.fast-set-immediate.StateTag')

type State = {
  [StateTag]: true
  rootQueue: TaskQueue
  currentQueue: TaskQueue
}

type Task = ImmediateTask | FastTask

const enum TaskKind {
  Fast = 1,
  Immediate = 2,
}

type TaskBase = {
  // Used by the intrusive queue implementation
  _prev: Task | null
  _next: Task | null
  _owner: TaskQueue | null

  callback: (...args: any[]) => any
  args: any[] | null
}

export type ImmediateTask = TaskBase & {
  kind: TaskKind.Immediate
  immediateObject: NextImmediate | null
  spawnedQueue: null
  rescheduledAsImmediate: null
}

export type FastTask = TaskBase & {
  kind: TaskKind.Fast
  immediateObject: null
  spawnedQueue: TaskQueue | null
  rescheduledAsImmediate: NodeJS.Immediate | null
}

function createFastTask(
  callback: Task['callback'],
  spawnedQueue: TaskQueue
): FastTask {
  const task = createTaskImpl(TaskKind.Fast, callback, null) as FastTask
  task.spawnedQueue = spawnedQueue
  return task
}

function createImmediateTask(
  callback: Task['callback'],
  args: Task['args'],
  immediateObject: NextImmediate
): ImmediateTask {
  const task = createTaskImpl(
    TaskKind.Immediate,
    callback,
    args
  ) as ImmediateTask
  task.immediateObject = immediateObject
  return task
}

function createTaskImpl(
  kind: TaskKind,
  callback: Task['callback'],
  args: Task['args']
): Task {
  return {
    kind,
    _prev: null,
    _next: null,
    _owner: null,
    callback,
    args,
    immediateObject: null,
    spawnedQueue: null,
    rescheduledAsImmediate: null,
  } as Task
}

type TaskQueue = IntrusiveQueue.Queue<Task> & {
  parent: TaskQueue | null
  // NOTE: We're tracking this separately on each queue so that it can be
  // enabled or disabled for a fast task's queue.
  isCapturingImmediates: boolean
}

function createTaskQueue(): TaskQueue {
  return { first: null, last: null, parent: null, isCapturingImmediates: false }
}

function createState(): State {
  const rootQueue = createTaskQueue()
  return {
    [StateTag]: true,
    rootQueue,
    currentQueue: rootQueue,
  }
}

function startCapturingImmediates(state: State) {
  debug?.('fast-set-immediate :: immediate capture was requested')
  wasEnabledAtLeastOnce = true
  state.currentQueue.isCapturingImmediates = true
}

function isCapturingImmediates(scheduler: Scheduler) {
  return scheduler.ownerState.currentQueue.isCapturingImmediates
}

export function scheduleFastTask(
  scheduler: Scheduler,
  callback: () => void
): FastTask {
  if (process.env.NEXT_RUNTIME === 'edge') {
    throw new InvariantError(
      'scheduleFastTask cannot be called in the edge runtime'
    )
  } else {
    const state = scheduler.ownerState
    const { currentQueue } = state

    // A fast task spawns a nested queue.
    // This allows it to schedule fast immediates which will
    // execute before the next fast task.
    const spawnedQueue = createTaskQueue()
    spawnedQueue.parent = currentQueue

    const callbackWithAsyncContext = bindSnapshot(callback)
    const task = createFastTask(callbackWithAsyncContext, spawnedQueue)

    IntrusiveQueue.push(currentQueue, task)
    return task
  }
}

export function cancelFastTask(task: FastTask) {
  if (process.env.NEXT_RUNTIME === 'edge') {
    throw new InvariantError(
      'cancelFastTask cannot be called in the edge runtime'
    )
  } else {
    const queue = task._owner
    if (queue) {
      IntrusiveQueue.remove(queue, task)
    } else if (task.rescheduledAsImmediate) {
      originalClearImmediate(task.rescheduledAsImmediate)
    }
  }
}

function scheduleImmediateTask(scheduler: Scheduler, task: Task) {
  const state = scheduler.ownerState
  const queue = state.currentQueue
  IntrusiveQueue.push(queue, task)
}

function cancelImmediateTask(_scheduler: Scheduler, task: Task) {
  const queue = task._owner
  if (queue) {
    IntrusiveQueue.remove(queue, task)
  }
}

function getNextTaskForScheduler(state: State): Task | null {
  while (true) {
    const currentQueue = state.currentQueue
    const node = IntrusiveQueue.takeNext(currentQueue)
    if (node !== null) {
      debug?.(
        `fast-set-immediate :: current queue ${currentQueue.parent ? 'nested' : 'root'} has work`
      )
      // There's still work on the current queue.
      return node
    }
    // The current queue is empty.
    currentQueue.isCapturingImmediates = false

    // Check if there's parent queues to return to.
    const parentQueue = currentQueue.parent
    if (parentQueue !== null) {
      // Return to the parent queue.
      debug?.('fast-set-immediate :: returning to parent queue')
      state.currentQueue = parentQueue
      continue
    } else {
      debug?.('fast-set-immediate :: root queue is empty')
      // We've exhausted the root queue, so there's no more work.
      return null
    }
  }
}

function executeScheduledTask(state: State, task: Task) {
  const { callback, args } = task

  // Avoid holding references to anything in the task.
  task.callback = noop
  task.args = null
  // _prev, _next and _owner were cleared when this task was popped from the queue

  if (task.kind === TaskKind.Fast) {
    // TODO: check scheduler state. if it bailed out,
    // pushing a new queue will be useless. If there was an error,
    // we should pass it to the callback

    // Before we run the task, start a new nested queue for it.
    // If it schedules any work, it'll end up on the nested queue
    // which will be exhausted before returning to the parent.
    // This lets us achieve nested execution of "tasks within tasks"
    debug?.('fast-set-immediate :: starting nested queue')

    if (task.spawnedQueue === null) {
      throw new InvariantError(
        'Expected scheduled fast task to have a spawned queue'
      )
    }
    state.currentQueue = task.spawnedQueue
  } else {
    const { immediateObject } = task
    if (immediateObject) {
      detachFromImmediateTask(immediateObject)
      task.immediateObject = null
    }
  }

  if (args !== null) {
    callback.apply(null, args)
  } else {
    callback()
  }
}

function noop() {}

function onSchedulerEnd(state: State): FastTasks.OnEnd {
  state.currentQueue.isCapturingImmediates = false
  return FastTasks.OnEnd.Finish
}

function onSchedulerBail(
  state: State,
  _currentTask: Task | null,
  _error: unknown
) {
  state.currentQueue.isCapturingImmediates = false

  // Reschedule everything that's queued as native immediates
  // in the order that the scheduler would execute it.
  let task: Task | null
  while ((task = getNextTaskForScheduler(state)) !== null) {
    scheduleQueuedTaskAsNativeImmediate(task)
  }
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

function scheduleQueuedTaskAsNativeImmediate(task: Task) {
  const { callback, args } = task

  const nativeImmediate =
    args !== null
      ? originalSetImmediate(callback, ...args)
      : originalSetImmediate(callback)

  if (task.kind === TaskKind.Immediate) {
    if (task.immediateObject !== null) {
      const hasRef = task.immediateObject[INTERNALS].hasRef
      if (!hasRef) {
        nativeImmediate.unref()
      }
      // Make our fake immediate object proxy all relevant operations
      // (clearing, ref(), unref(), hasRef()) to the actual native immediate.
      proxyQueuedImmediateToNativeImmediate(
        task.immediateObject,
        nativeImmediate
      )
    }
  } else {
    // Expose the native immediate back to the fast task object
    // so that it can be cancelled by `cancelFastTask`
    task.rescheduledAsImmediate = nativeImmediate
  }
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
  if (scheduler === null || !isCapturingImmediates(scheduler)) {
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
    FastTasks.bail(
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

  const task = createImmediateTask(
    callbackWithAsyncContext,
    args,
    immediateObject
  )
  scheduleImmediateTask(scheduler, task)

  attachToImmediateTask(immediateObject, scheduler, task)

  return immediateObject
}

function patchedSetImmediatePromise<T = void>(
  value: T,
  options?: import('node:timers').TimerOptions
): Promise<T> {
  const scheduler = getCurrentScheduler()
  if (scheduler === null || !isCapturingImmediates(scheduler)) {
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
      task: Task | null
      nativeImmediate: null
    }
  | {
      hasRef: null
      scheduler: null
      task: null
      nativeImmediate: NodeJS.Immediate
    }

function attachToImmediateTask(
  immediateObject: NextImmediate,
  scheduler: Scheduler,
  task: Task
) {
  const internals = immediateObject[INTERNALS]
  internals.scheduler = scheduler
  internals.task = task
}

function detachFromImmediateTask(immediateObject: NextImmediate) {
  const internals = immediateObject[INTERNALS]
  internals.scheduler = null
  internals.task = null
}

function proxyQueuedImmediateToNativeImmediate(
  immediateObject: NextImmediate,
  nativeImmediate: NodeJS.Immediate
) {
  const internals = immediateObject[INTERNALS]
  internals.hasRef = null
  internals.scheduler = null
  internals.task = null
  internals.nativeImmediate = nativeImmediate
}

/** Makes sure that we're implementing all the public `Immediate` methods */
interface NativeImmediate extends NodeJS.Immediate {}

/** Implements a shim for the native `Immediate` class returned by `setImmediate` */
class NextImmediate implements NativeImmediate {
  [INTERNALS]: NextImmediateInternals = {
    scheduler: null,
    task: null,
    hasRef: true,
    nativeImmediate: null,
  }
  hasRef() {
    const internals = this[INTERNALS]
    if (internals.task) {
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
    if (internals.task) {
      internals.hasRef = true
    } else if (internals.nativeImmediate) {
      internals.nativeImmediate.ref()
    }
    return this
  }
  unref() {
    const internals = this[INTERNALS]
    if (internals.task) {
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
    if (internals.scheduler && internals.task) {
      // this is still queued. drop it.
      const { scheduler, task } = internals
      internals.scheduler = null
      internals.task = null
      cancelImmediateTask(scheduler, task)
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
