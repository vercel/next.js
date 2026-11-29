import { InvariantError } from '../../../shared/lib/invariant-error'

export type Scheduler<TTask, TState> = {
  state: ExecutionState
  currentTask: TTask | null

  ownerState: TState
  onBail: (
    ownerState: TState,
    currentTask: TTask | null,
    error: unknown
  ) => void
}

export enum OnEnd {
  Reschedule = 1,
  Finish = 2,
}

export type SomeScheduler = Scheduler<unknown, unknown>

enum ExecutionState {
  Waiting = 1,
  Working = 2,
  Finished = 3,
  Abandoned = 4,
}

const ORIGINAL_NEXT_TICK_KEY = Symbol.for('next.fast-tasks.nextTick')

type GlobalThisWithState = typeof globalThis & {
  [ORIGINAL_NEXT_TICK_KEY]?: typeof process.nextTick
}

// Re-evaluations in dev should always use the same base/original functions.
const originalNextTick =
  (globalThis as GlobalThisWithState)[ORIGINAL_NEXT_TICK_KEY] ??
  ((globalThis as GlobalThisWithState)[ORIGINAL_NEXT_TICK_KEY] =
    process.nextTick)

let pendingNextTicks = 0

let _currentScheduler: SomeScheduler | null = null

export function getCurrentScheduler(): SomeScheduler | null {
  return _currentScheduler
}

function setCurrentScheduler(scheduler: SomeScheduler) {
  _currentScheduler = scheduler
  debug?.(`started :: set new scheduler`)
}

function clearCurrentScheduler() {
  _currentScheduler = null
  if (debug) {
    debug?.(`scheduler :: cleared scheduler`)
  }
}

function install() {
  if (process.env.NEXT_RUNTIME === 'edge') {
    // Nothing to patch. The exported functions all error if used in the edge runtime,
    // so we're not going to violate any assumptions by not patching.
    return
  } else {
    debug?.('installing nextTick patch')
    process.nextTick = patchedNextTick
  }
}

export function defineScheduler<TTask, TState>(
  getNextTask: (ownerState: TState) => TTask | null,
  executeTask: (ownerState: TState, task: TTask) => void,
  onEnd: (ownerState: TState) => OnEnd,
  onBail: Scheduler<TTask, TState>['onBail']
) {
  /**
   * Entrypoint - initializes a scheduler and sets it up
   * to run scheduled work at the end of the native task.
   * */
  function startSchedulerInNativeTask(
    ownerState: TState
  ): Scheduler<TTask, TState> {
    if (process.env.NEXT_RUNTIME === 'edge') {
      throw new InvariantError(
        'startSchedulerInNativeTask cannot be called in the edge runtime'
      )
    } else {
      debug?.('scheduler :: nextTick capture was requested')
      const currentScheduler = getCurrentScheduler()
      if (currentScheduler !== null) {
        throw new InvariantError(
          `Cannot start a new scheduler before the previous one finishes (state: ${ExecutionState[currentScheduler.state]})`
        )
      }

      const scheduler: Scheduler<TTask, TState> = {
        state: ExecutionState.Waiting,
        currentTask: null,
        ownerState,
        onBail,
      }
      setCurrentScheduler(scheduler as SomeScheduler)

      try {
        scheduleWorkAfterNextTicksAndMicrotasks(scheduler)
        return scheduler
      } catch (err) {
        // If this error comes from a bail() call, rethrow it.
        if (scheduler.state === ExecutionState.Abandoned) {
          throw err
        }
        // Otherwise, bail out here.
        bail(
          scheduler,
          new InvariantError(
            'An unexpected error occurred while starting to capture nextTicks',
            {
              cause: err,
            }
          )
        )
      }
    }
  }

  /**
   * Execute the next fast task once ongoing work is done.
   *
   * Waits until all nextTicks and microtasks spawned from the current task are done,
   * then executes any immediates that they queued.
   *
   * @param scheduler The current scheduler, which must be waiting.
   * @throws {InvariantError} If the scheduler is not waiting.
   */
  function scheduleWorkAfterNextTicksAndMicrotasks(
    scheduler: Scheduler<TTask, TState>
  ) {
    const attemptId = getScheduleAttemptId()
    debug?.(`scheduler :: scheduling work attempt: ${attemptId}`)

    if (scheduler.state !== ExecutionState.Waiting) {
      debug?.(
        `scheduler :: cannot schedule work attempt (state: ${ExecutionState[scheduler.state]})`,
        scheduler
      )
      // TODO(bail): shouldn't this be a bail?
      throw new InvariantError(
        `scheduleWorkAfterTicksAndMicrotasks can only be called while waiting (state: ${ExecutionState[scheduler.state]})`
      )
    }

    // We want to execute "fast tasks" after all the nextTicks and microtasks
    // spawned from the current task are done.
    // The ordering here is:
    //
    // 1. sync code
    // 2. process.nextTick (scheduled from sync code, or from one of these nextTicks)
    // 3. microtasks
    // 4. process.nextTick (scheduled from microtasks, e.g. `queueMicrotask(() => process.nextTick(callback))`)
    // 5. back to step 3 if a callback from step 4 queued microtasks, until both queues are empty
    //
    // We want to run in step 4, once nothing else is left to run before the next task.
    // However, there might also be other callbacks scheduled to run in that step.
    // But importantly, they had to be scheduled using a `process.nextTick`, so we can detect them:
    // - The ones queued behind us are still pending when we run, so `pendingNextTicks > 0`.
    // - The ones queued ahead of us have already run by then, so `pendingNextTicks` can be back to 0
    //   even though the microtasks that they queued only run in step 5.
    //   We detect those when we queue ourselves instead (`hadPendingNextTicks`).
    // In both cases, we'll just reschedule ourselves in the same way again to let them run first.
    // (this process can theoretically repeat multiple times, hence the recursion).

    queueMicrotask(() => {
      // The nextTick queue is FIFO: every nextTick that is pending now will run before our callback below.
      const hadPendingNextTicks = pendingNextTicks > 0

      // (note that this call won't increment `pendingNextTicks`,
      // only the patched `process.nextTick` does that, so this won't loop infinitely)
      originalNextTick(() => {
        // We're now in a nextTick, which means that we're executing inside `processTicksAndRejections`:
        // https://github.com/nodejs/node/blob/d546e7fd0bc3cbb4bcc2baae6f3aa44d2e81a413/lib/internal/process/task_queues.js#L84
        // All the work scheduled here will happen within that `processTicksAndRejections` loop.
        // Reading the source of `processTicksAndRejections` can help understand the timing here --
        // All we're really doing is strategically pushing callbacks into the two queues
        // (nextTicks and microtasks) that that function is currently looping over.
        debug?.(`scheduler :: running work attempt: ${attemptId}`)

        try {
          if (
            scheduler.state === ExecutionState.Abandoned ||
            getCurrentScheduler() !== scheduler
          ) {
            debug?.(`scheduler :: the scheduler was abandoned`)
            // TODO(bail): maybe we don't skip it here,
            // and let performWork handle it?
            return
          }
          if (hadPendingNextTicks || pendingNextTicks > 0) {
            // Other nextTicks have been scheduled. Let those and their microtasks run first, then try again --
            // we're simulating a event loop task, so all nextTicks and microtasks should be exhausted before we execute.
            debug?.(`scheduler :: yielding to nextTicks and their microtasks`)
            return scheduleWorkAfterNextTicksAndMicrotasks(scheduler)
          }

          // There's no other nextTicks, we're the last one, so we're about to move on to the next task (likely a timer).
          // Now, we can try and execute any queued immediates.
          return performWork(scheduler, attemptId)
        } catch (err) {
          // If this error comes from a bail() call, rethrow it.

          // typescript can't tell that the state might've been mutated
          // and the narrowing from above is no longer valid
          const schedulerAfterWork = scheduler as Scheduler<TTask, TState>
          if (schedulerAfterWork.state === ExecutionState.Abandoned) {
            throw err
          }

          // Otherwise, bail out here (which will trigger an uncaught exception)
          // Note that we're using the same microtask trick as `safelyRunNextTickCallback`.
          queueMicrotask(() => {
            bail(
              scheduler,
              new InvariantError(
                'An unexpected error occurred while executing immediates',
                { cause: err }
              )
            )
          })
        }
      })
    })
  }

  /** Execute one task, and schedule a check for more (in case there's others in the queue) */
  function performWork(scheduler: Scheduler<TTask, TState>, attemptId: number) {
    if (scheduler.state === ExecutionState.Abandoned) {
      return
    }
    const label = debug
      ? `scheduler :: work ${(attemptId + '').padEnd(4)}`
      : undefined

    debug?.(`${label} :: performing work`)

    if (scheduler.state !== ExecutionState.Waiting) {
      throw new InvariantError(
        `performWork can only be called while waiting (state: ${ExecutionState[scheduler.state]})`
      )
    }

    scheduler.state = ExecutionState.Working
    const taskItem = getNextTask(scheduler.ownerState)
    scheduler.currentTask = taskItem

    if (taskItem !== null) {
      debug?.(`${label} :: executing queued immediate`)

      executeTaskItem(scheduler, taskItem)

      // Schedule the loop again in case there's more immediates after this one.
      // Note that we can't just check if the queue is empty now, because new immediates
      // might still be scheduled asynchronously, from an upcoming nextTick or microtask.
      scheduler.state = ExecutionState.Waiting
      return scheduleWorkAfterNextTicksAndMicrotasks(scheduler)
    }

    debug?.(`${label} :: no immediates or tasks queued, finishing`)
    const onEndRes = onEnd(scheduler.ownerState)
    if (onEndRes === OnEnd.Reschedule) {
      debug?.(`${label} :: rescheduling because of onEnd`)
      scheduler.state = ExecutionState.Waiting
      return scheduleWorkAfterNextTicksAndMicrotasks(scheduler)
    }

    finishScheduling(scheduler)
    debug?.(`${label} :: done`)
  }

  function executeTaskItem(
    scheduler: Scheduler<TTask, TState>,
    taskItem: TTask
  ) {
    // Execute the task.

    // If a sync error was thrown in the task, we want to trigger a `uncaughtException`.
    // However, we're executing in a nextTick, and if a nextTick callback errors,
    // It'll break out of `processTicksAndRejections` (note the lack of a `catch` block):
    //   https://github.com/nodejs/node/blob/d546e7fd0bc3cbb4bcc2baae6f3aa44d2e81a413/lib/internal/process/task_queues.js#L81-L97
    // Meaning that the event loop will stop executing nextTicks and move on to the next timer
    // (or other phase of the event loop, but we expect to be running in a sequence of timers here).
    // Then, the remaining ticks will run after that timer, since they're still in the queue.
    //
    // This would completely break the timing we're trying to achieve here --
    // The point of this patch is to execute immediates before the next timer!
    // So, we need to work around this behavior. (both here and in our `process.nextTick` patch).
    //
    // We can sidestep this by catching the synchronous error and rethrowing it in a microtask.
    // (NOTE: if we use `queueMicrotask`, it'll trigger `uncaughtException`, not `unhandledRejection`,
    // because there's no promise being rejected.)
    //
    // This will make `uncaughtException` happen:
    // - Before the next fast task (`scheduleWorkAfterNextTicksAndMicrotasks` also uses `queueMicrotask`).
    //   This is good, and matches usual observable behavior of immediates.
    // - AFTER nextTicks scheduled from the immediate itself.
    //   This deviates from native setImmediate, which would call `uncaughtException` first,
    //   and skip ahead to the next task as explained above.
    //
    // This is technically an observable difference in behavior, but it seems niche enough that
    // it shouldn't cause problems -- we don't expect user code to use `uncaughtException` for control flow,
    // only error reporting, so subtly changing the timing shouldn't matter.

    let didThrow = false
    let thrownValue: unknown = undefined
    queueMicrotask(() => {
      if (didThrow) {
        debug?.(
          'scheduler :: rethrowing sync error from fast task in microtask'
        )
        throw thrownValue
      }
    })

    try {
      executeTask(scheduler.ownerState, taskItem)
    } catch (err) {
      // We'll rethrow the error in the microtask above.
      // TODO(bail): maybe we should check for bails here?
      didThrow = true
      thrownValue = err
    }
  }

  function finishScheduling(scheduler: Scheduler<TTask, TState>) {
    if (scheduler.state === ExecutionState.Abandoned) {
      return
    }

    // This check enforces that we run performWork at least once before stopping
    // to make sure that we've waited for all the nextTicks and microtasks
    // that might've scheduled some immediates after sync code.
    if (scheduler.state !== ExecutionState.Working) {
      throw new InvariantError(
        `Cannot finish execution before scheduler is finished (state: ${ExecutionState[scheduler.state]})`
      )
    }

    scheduler.state = ExecutionState.Finished

    if (getCurrentScheduler() === scheduler) {
      clearCurrentScheduler()
    }
  }

  return {
    startSchedulerInNativeTask,
  }
}

let nextScheduleAttemptId = 0

function getScheduleAttemptId() {
  const attemptId = nextScheduleAttemptId
  nextScheduleAttemptId = (nextScheduleAttemptId % Number.MAX_SAFE_INTEGER) + 1
  return attemptId
}

/**
 * This should always be called a task after `startSchedulerInNativeTask`
 * to make sure that everything executed as expected and we're not left in an inconsistent state.
 * Ideally, this wouldn't be necessary, but we're not in control of the event loop
 * and need to guard against unexpected behaviors not forseen in this implementation,
 * so we have to be defensive.
 */
export function expectNoPendingTasks() {
  if (process.env.NEXT_RUNTIME === 'edge') {
    throw new InvariantError(
      'expectNoPendingTasks cannot be called in the edge runtime'
    )
  } else {
    debug?.('scheduler :: asserting that no tasks are pending')
    const currentScheduler = getCurrentScheduler()
    if (currentScheduler !== null) {
      bail(
        currentScheduler,
        new InvariantError(
          `Expected all fast tasks to have been executed (state: ${ExecutionState[currentScheduler.state]})`
        )
      )
    }
  }
}

export function bail<TTask, TState>(
  scheduler: Scheduler<TTask, TState>,
  error: Error
): never {
  debug?.('scheduler :: bailing', error, scheduler)
  // Reset the state as best we can to prevent further crashes.
  // Otherwise, any subsequent call to `DANGEROUSLY_runPendingImmediatesAfterCurrentTask`
  // would error, requiring a server restart to fix.
  const currentScheduler = getCurrentScheduler()
  if (currentScheduler === scheduler) {
    clearCurrentScheduler()
  }

  scheduler.state = ExecutionState.Abandoned

  // If we have any queued immediates, schedule them with native `setImmediate` and clear the queue.
  // We don't want to skip running them altogether, because that could lead to
  // e.g. hanging promises (for `new Promise((resolve) => setImmediate(resolve))`),
  // but we're in an inconsistent state and can't run them as fast immediates,
  // so this is the next best thing.

  scheduler.onBail(scheduler.ownerState, scheduler.currentTask, error)

  // Don't reset `pendingNextTicks` -- it will reset to 0 on its own as the nextTicks execute.
  // If we set it to 0 here while we still have pending ticks, they'd decrement it below 0.

  throw error
}

//========================================================

function patchedNextTick<TArgs extends any[]>(
  callback: (...args: TArgs) => void,
  ...args: TArgs
): void
function patchedNextTick() {
  // NOTE: when running nested executions, we need to keep
  // nextTick patched even when the current scheduler isn't capturing,
  // because we need to know when to end it.
  const currentScheduler = getCurrentScheduler()

  if (currentScheduler === null) {
    return originalNextTick.apply(
      null,
      // @ts-expect-error: this is valid, but typescript doesn't get it
      arguments
    )
  }

  if (arguments.length === 0 || typeof arguments[0] !== 'function') {
    // Let the original nextTick error for invalid arguments
    // so that we don't have to mirror the error message.
    originalNextTick.apply(
      null,
      // @ts-expect-error: explicitly passing arguments that we know are invalid
      arguments
    )

    // We expect the above call to throw. If it didn't, something's broken.
    bail(
      currentScheduler,
      new InvariantError(
        'Expected process.nextTick to reject invalid arguments'
      )
    )
  }

  debug?.(
    `scheduler :: process.nextTick called (previous pending: ${pendingNextTicks})`
  )

  const callback: (...args: any[]) => any = arguments[0]
  const args: any[] | null =
    arguments.length > 1 ? Array.prototype.slice.call(arguments, 1) : null

  pendingNextTicks += 1
  return originalNextTick(safelyRunNextTickCallback, callback, args)
}

function safelyRunNextTickCallback(
  callback: (...args: any[]) => any,
  args: any[] | null
) {
  pendingNextTicks -= 1
  debug?.(
    `scheduler :: process.nextTick executing (still pending: ${pendingNextTicks})`
  )

  // Synchronous errors in nextTick break out of `processTicksAndRejections` and cause us
  // to move on to the next timer without having executed the whole nextTick queue,
  // which breaks our entire scheduling mechanism. See `performWork` for more details.
  try {
    if (args !== null) {
      callback.apply(null, args)
    } else {
      callback()
    }
  } catch (err) {
    // We want to make sure `nextTick` is cheap, so unlike `performWork`,
    // we only queue the microtask if an error actually occurs.
    // This (observably) changes the timing of `uncaughtException` even more,
    // because it'll run after microtasks queued from the nextTick,
    // but hopefully this is niche enough to not affect any real world code.
    queueMicrotask(() => {
      debug?.(`scheduler :: rethrowing sync error from nextTick in a microtask`)
      throw err
    })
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
