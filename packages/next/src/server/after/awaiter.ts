import { InvariantError } from '../../shared/lib/invariant-error'
import type { WaitUntil } from './builtin-request-context'

export const DEFERRED_CLOSE_WAIT_UNTIL = Symbol.for(
  'next.deferredCloseWaitUntil'
)

export type DeferredCloseTracker = {
  enter(): boolean
  leave(): void
}

/**
 * Wraps an {@link AwaiterOnce} with a lightweight open-response gate so
 * close-time revalidations can skip eager Promise allocation while keeping
 * graceful shutdown waiting until all tracked responses close and register any
 * late revalidations (including on custom servers calling `close()` concurrently
 * with HTTP draining).
 */
export function createDeferredCloseAwaiter(options?: {
  onError?: (error: unknown) => void
}): {
  waitUntil: WaitUntil
  awaiting: () => Promise<void>
} {
  const awaiter = new AwaiterOnce(options)
  let pendingCloses = 0
  let drainedResolve: (() => void) | undefined
  let drainedPromise: Promise<void> | undefined
  let closed = false

  const tracker: DeferredCloseTracker = {
    enter(): boolean {
      if (closed) {
        return false
      }
      pendingCloses++
      return true
    },
    leave(): void {
      pendingCloses--
      if (pendingCloses === 0 && drainedResolve !== undefined) {
        const resolve = drainedResolve
        drainedResolve = undefined
        drainedPromise = undefined
        resolve()
      }
    },
  }

  ;(awaiter.waitUntil as unknown as Record<symbol, unknown>)[
    DEFERRED_CLOSE_WAIT_UNTIL
  ] = tracker

  const waitForPendingCloses = (): Promise<void> =>
    (drainedPromise ??= new Promise<void>((resolve) => {
      drainedResolve = resolve
    }))

  const awaiting = async (): Promise<void> => {
    while (pendingCloses > 0) {
      await waitForPendingCloses()
    }
    closed = true
    await awaiter.awaiting()
  }

  return { waitUntil: awaiter.waitUntil, awaiting }
}

/**
 * Provides a `waitUntil` implementation which gathers promises to be awaited later (via {@link AwaiterMulti.awaiting}).
 * Unlike a simple `Promise.all`, {@link AwaiterMulti} works recursively --
 * if a promise passed to {@link AwaiterMulti.waitUntil} calls `waitUntil` again,
 * that second promise will also be awaited.
 */
export class AwaiterMulti {
  // We count the pending promises instead of storing them. A promise that never
  // settles would stay here until the server closes, and it retains the async
  // context of its caller, which usually includes the request.
  private pending = 0
  private settledResolve: (() => void) | undefined
  private settledPromise: Promise<void> | undefined
  private onError: (error: unknown) => void

  constructor({ onError }: { onError?: (error: unknown) => void } = {}) {
    this.onError = onError ?? console.error
  }

  public waitUntil = (promise: Promise<unknown>): void => {
    let isSettled = false
    const settled = () => {
      // A thenable might call back more than once.
      if (isSettled) {
        return
      }
      isSettled = true
      this.pending--
      if (this.pending === 0 && this.settledResolve !== undefined) {
        const resolve = this.settledResolve
        this.settledResolve = undefined
        this.settledPromise = undefined
        resolve()
      }
    }

    promise.then(settled, (err) => {
      settled()
      this.onError(err)
    })
    // Count it after `then`, so a thenable that throws is not counted.
    this.pending++
  }

  public async awaiting(): Promise<void> {
    while (this.pending > 0) {
      await (this.settledPromise ??= new Promise<void>((resolve) => {
        this.settledResolve = resolve
      }))
    }
  }
}

/**
 * Like {@link AwaiterMulti}, but can only be awaited once.
 * If {@link AwaiterOnce.waitUntil} is called after that, it will throw.
 */
export class AwaiterOnce {
  private awaiter: AwaiterMulti
  private done: boolean = false
  private pending: Promise<void> | undefined

  constructor(options: { onError?: (error: unknown) => void } = {}) {
    this.awaiter = new AwaiterMulti(options)
  }

  public waitUntil = (promise: Promise<unknown>): void => {
    if (this.done) {
      throw new InvariantError(
        'Cannot call waitUntil() on an AwaiterOnce that was already awaited'
      )
    }
    return this.awaiter.waitUntil(promise)
  }

  public async awaiting(): Promise<void> {
    if (!this.pending) {
      this.pending = this.awaiter.awaiting().finally(() => {
        this.done = true
      })
    }
    return this.pending
  }
}
