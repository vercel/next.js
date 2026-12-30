import { createPromiseWithResolvers } from '../../../shared/lib/promise-with-resolvers'

/**
 * Wraps an async task so that runs never overlap, and triggers that arrive
 * while a run is active are coalesced into a single trailing run.
 *
 * - When idle, a trigger starts a run immediately (synchronously, up to the
 *   task's first `await`).
 * - While a run is active, triggers only mark a rerun as pending. Any number of
 *   them collapse into one run that starts after the active run settles, so it
 *   observes the latest state.
 * - A rejected run still releases the runner, so pending and later triggers
 *   keep running.
 *
 * Each trigger returns the promise of the run that handles it, which rejects
 * if that run's task does.
 */
export function serializeAndCoalesce(
  task: () => Promise<void>
): () => Promise<void> {
  let isRunning = false
  let pendingRun: PromiseWithResolvers<void> | undefined

  const start = async (): Promise<void> => {
    isRunning = true
    try {
      await task()
    } finally {
      if (pendingRun) {
        const { resolve } = pendingRun
        pendingRun = undefined
        resolve(start())
      } else {
        isRunning = false
      }
    }
  }

  return function trigger() {
    if (!isRunning) {
      return start()
    }
    pendingRun ??= createPromiseWithResolvers<void>()
    return pendingRun.promise
  }
}
