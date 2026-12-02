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
 * Each trigger returns the promise of the run that handles it. The runner
 * doesn't observe that promise itself: if the caller drops it, a rejection
 * surfaces as an unhandled rejection, like it would for an async event
 * listener.
 */
export function serializeAndCoalesce(
  task: () => Promise<void>
): () => Promise<void> {
  let isRunning = false
  let pendingRun:
    | { promise: Promise<void>; resolve: (run: Promise<void>) => void }
    | undefined

  const start = (): Promise<void> => {
    isRunning = true
    let markSettled!: () => void
    const settled = new Promise<void>((resolve) => {
      markSettled = resolve
    })
    // Settlement is tracked separately so that no handler is attached to the
    // returned promise.
    const run = (async () => {
      try {
        await task()
      } finally {
        markSettled()
      }
    })()

    settled.then(() => {
      if (pendingRun) {
        const { resolve } = pendingRun
        pendingRun = undefined
        resolve(start())
      } else {
        isRunning = false
      }
    })

    return run
  }

  return function trigger() {
    if (!isRunning) {
      return start()
    }
    if (!pendingRun) {
      let resolve!: (run: Promise<void>) => void
      const promise = new Promise<void>((r) => {
        resolve = r
      })
      pendingRun = { promise, resolve }
    }
    return pendingRun.promise
  }
}
