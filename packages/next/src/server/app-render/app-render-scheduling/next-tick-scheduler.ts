import { InvariantError } from '../../../shared/lib/invariant-error'
import {
  cancelFastTask,
  expectFastTaskToBeFinished,
  expectNoPendingImmediates,
  scheduleFastTask,
  startTaskScheduler,
  unpatchedSetImmediate,
  type FastTask as FastTaskHandle,
  type Scheduler as FastTaskScheduler,
} from '../../node-environment-extensions/fast-set-immediate.external'
import type { SequentialTaskScheduler } from './types'

// let shouldAttemptPatching = true

// function warnAboutTimers() {
//   console.warn(
//     "Next.js cannot guarantee that Cache Components will run as expected due to the current runtime's implementation of `setImmediate()` and `process.nextTick()`.\nPlease report a github issue here: https://github.com/vercel/next.js/issues/new/"
//   )
// }

export const usesNativeTasks = false

/**
 * Allows scheduling multiple tasks that are guaranteed to run in the same iteration of the event loop.
 *
 * This implementation does not actually use real tasks. Instead, it simulates task-like behavior
 * using `process.nextTick`, same as what we do in the `fast-set-immediate` implementation.
 *
 * @param tasks - the callbacks to run. NOTE: the array is cleared after tasks are executed or aborted.
 * */
export const scheduleSequentialTasks: SequentialTaskScheduler = (
  tasks,
  signal
) => {
  if (process.env.NEXT_RUNTIME === 'edge') {
    throw new InvariantError(
      'scheduleSequentialTasks cannot be called in the edge runtime'
    )
  } else {
    if (tasks.length === 0) return
    if (signal?.aborted) return

    const remainingTasks: (FastTaskHandle | null)[] = []

    const onEnd = () => {
      tasks.length = 0
      remainingTasks.length = 0

      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort)
      }
    }

    let onAbort: (() => void) | undefined
    if (signal) {
      onAbort = () => {
        for (let i = 0; i < remainingTasks.length; i++) {
          const taskHandle = remainingTasks[i]
          if (taskHandle !== null) {
            cancelFastTask(taskHandle)
          }
        }
        onEnd()
      }
      signal?.addEventListener('abort', onAbort, ONCE)
    }

    const runCallback = (
      callback: () => void,
      taskIndex: number,
      scheduler: FastTaskScheduler,
      prevTaskHandle: FastTaskHandle | null
    ) => {
      if (prevTaskHandle !== null) {
        expectFastTaskToBeFinished(scheduler, prevTaskHandle)
      }
      remainingTasks[taskIndex] = null
      if (taskIndex === tasks.length - 1) {
        try {
          return callback()
        } finally {
          onEnd()
        }
      }
      return callback()
    }

    unpatchedSetImmediate(() => {
      const scheduler = startTaskScheduler()

      let prevTaskHandle: FastTaskHandle | null = null
      for (let taskIndex = 0; taskIndex < tasks.length; taskIndex++) {
        const task = tasks[taskIndex]

        const taskHandle = scheduleFastTask(
          scheduler,
          runCallback.bind(null, task, taskIndex, scheduler, prevTaskHandle)
        )
        remainingTasks.push(taskHandle)
        prevTaskHandle = taskHandle
      }
    })
    unpatchedSetImmediate(expectNoPendingImmediates)
  }
}

const ONCE = { once: true }
