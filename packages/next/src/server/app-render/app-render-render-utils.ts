import { InvariantError } from '../../shared/lib/invariant-error'
import {
  scheduleSequentialTasks,
  usesNativeTasks,
} from './app-render-scheduling/index'
import {
  DANGEROUSLY_runPendingImmediatesAfterCurrentTask,
  DANGEROUSLY_startCapturingImmediatesInScheduler,
  expectNoPendingImmediates,
} from '../node-environment-extensions/fast-set-immediate.external'
import { isThenable } from '../../shared/lib/is-thenable'

function noop() {}

const checkStateBeforeTask = usesNativeTasks ? expectNoPendingImmediates : noop

const startCapturingImmediates = usesNativeTasks
  ? DANGEROUSLY_runPendingImmediatesAfterCurrentTask
  : DANGEROUSLY_startCapturingImmediatesInScheduler

/**
 * This is a utility function to make scheduling sequential tasks that run back to back easier.
 * We schedule on the same queue (setTimeout) at the same time to ensure no other events can sneak in between.
 *
 * The first function runs in the first task. Each subsequent function runs in its own task.
 * The returned promise resolves after the last task completes.
 */
export function runInSequentialTasks<R>(
  first: () => R,
  ...rest: Array<() => void>
): Promise<Awaited<R>> {
  if (process.env.NEXT_RUNTIME === 'edge') {
    throw new InvariantError(
      '`runInSequentialTasks` should not be called in edge runtime.'
    )
  } else {
    const abortController = new AbortController()
    return new Promise<Awaited<R>>((resolve, reject) => {
      const tasks: (() => void)[] = []

      let result: R
      tasks.push(() => {
        try {
          checkStateBeforeTask()
          startCapturingImmediates()
          result = first()
          // If the first function returns a thenable, suppress unhandled
          // rejections. A later task in the sequence (e.g. an abort) may
          // cause the promise to reject, and we don't want that to surface
          // as an unhandled rejection — the caller will observe the
          // rejection when they await the returned promise.
          if (isThenable(result)) {
            result.then(noop, noop)
          }
        } catch (err) {
          // clear remaining tasks
          abortController.abort()
          reject(err)
        }
      })

      for (let i = 0; i < rest.length; i++) {
        const fn = rest[i]
        tasks.push(() => {
          try {
            checkStateBeforeTask()
            startCapturingImmediates()
            fn()
          } catch (err) {
            // clear remaining tasks
            abortController.abort()
            reject(err)
          }
        })
      }

      // We wait a task before resolving
      tasks.push(() => {
        try {
          checkStateBeforeTask()
          resolve(result as Awaited<R>)
        } catch (err) {
          reject(err)
        }
      })

      scheduleSequentialTasks(tasks, abortController.signal)
    }).then(
      (res) => {
        expectNoPendingImmediates()
        return res
      },
      (err) => {
        expectNoPendingImmediates()
        throw err
      }
    )
  }
}
