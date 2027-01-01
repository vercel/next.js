import PromiseQueue from 'next/dist/compiled/p-queue'
import type { RequestLifecycleOpts } from '../base-server'
import type { AfterCallback, AfterTask } from './after'
import { InvariantError } from '../../shared/lib/invariant-error'
import { isThenable } from '../../shared/lib/is-thenable'
import {
  workAsyncStorage,
  type WorkStore,
} from '../app-render/work-async-storage.external'
import {
  cloneRevalidationState,
  diffRevalidationState,
  executeRevalidates,
  hasPendingRevalidations,
  withExecuteRevalidates,
  type RevalidationState,
} from '../revalidation-utils'
import {
  bindSnapshot,
  captureAsyncContext,
  runInCapturedAsyncContext,
  type CapturedAsyncContext,
} from '../app-render/async-local-storage'
import type { WorkUnitStore } from '../app-render/work-unit-async-storage.external'
import { afterTaskAsyncStorage } from '../app-render/after-task-async-storage.external'
import { scheduleImmediate } from '../../lib/scheduler'
import { DEFERRED_CLOSE_WAIT_UNTIL, type DeferredCloseTracker } from './awaiter'

export { DEFERRED_CLOSE_WAIT_UNTIL, type DeferredCloseTracker }

function getDeferredCloseTracker(
  waitUntil: RequestLifecycleOpts['waitUntil'] | undefined
): DeferredCloseTracker | undefined {
  if (!waitUntil) {
    return undefined
  }
  const tracker = (waitUntil as unknown as Record<symbol, unknown>)[
    DEFERRED_CLOSE_WAIT_UNTIL
  ]
  if (
    typeof tracker === 'object' &&
    tracker !== null &&
    typeof (tracker as DeferredCloseTracker).enter === 'function' &&
    typeof (tracker as DeferredCloseTracker).leave === 'function'
  ) {
    return tracker as DeferredCloseTracker
  }
  return undefined
}

export type AfterContextOpts = {
  waitUntil: RequestLifecycleOpts['waitUntil'] | undefined
  onClose: RequestLifecycleOpts['onClose']
  onTaskError: RequestLifecycleOpts['onAfterTaskError'] | undefined
}

export class AfterContext {
  private waitUntil: RequestLifecycleOpts['waitUntil'] | undefined
  private onClose: RequestLifecycleOpts['onClose']
  private onTaskError: RequestLifecycleOpts['onAfterTaskError'] | undefined

  private isRequestClosed: boolean = false
  private initialOnCloseError: null | { error: unknown } = null

  private runCallbacksOnClosePromise: Promise<void> | undefined
  private callbackQueue: PromiseQueue | undefined = undefined
  private workUnitStores: Set<WorkUnitStore> | undefined = undefined
  private executedRevalidations: RevalidationState | undefined = undefined
  private revalidateOnClose: (() => void) | undefined = undefined
  private deferredRevalidateWorkStore: WorkStore | undefined = undefined
  private deferredRevalidateSnapshot: CapturedAsyncContext | undefined =
    undefined
  private deferredCloseTracker: DeferredCloseTracker | undefined = undefined

  constructor({ waitUntil, onClose, onTaskError }: AfterContextOpts) {
    this.waitUntil = waitUntil
    this.onClose = onClose
    this.onTaskError = onTaskError

    try {
      onClose(() => {
        this.isRequestClosed = true

        // TODO(after): it's not ideal that we'll only switch the `phase` of a WorkUnitStore
        // if `after()` was called inside it. We should probably track this whenever a store is created
        if (this.workUnitStores) {
          for (const workUnitStore of this.workUnitStores) {
            workUnitStore.phase = 'after'
          }
        }

        const revalidate = this.revalidateOnClose
        if (revalidate) {
          this.revalidateOnClose = undefined
          revalidate()
        } else if (this.deferredRevalidateWorkStore) {
          this.flushDeferredRevalidationsOnClose()
        }
      })
    } catch (err) {
      // If onClose is broken, report errors lazily, when after() is called.
      this.initialOnCloseError = { error: err }
    }
  }

  private flushDeferredRevalidationsOnClose(): void {
    const workStore = this.deferredRevalidateWorkStore
    const snapshot = this.deferredRevalidateSnapshot
    const tracker = this.deferredCloseTracker
    this.deferredRevalidateWorkStore = undefined
    this.deferredRevalidateSnapshot = undefined
    this.deferredCloseTracker = undefined
    try {
      if (!workStore || !snapshot) {
        return
      }
      const previous = this.executedRevalidations
      this.executedRevalidations = undefined
      const waitUntil = this.waitUntil
      if (!waitUntil) {
        return
      }
      let result: false | Promise<void>
      try {
        result = runInCapturedAsyncContext(snapshot, () => {
          if (!hasPendingRevalidations(workStore)) {
            return false
          }
          // Capture synchronously at close, before after() callbacks start.
          // Their existing completion flush handles callback revalidations.
          const current = cloneRevalidationState(workStore)
          return executeRevalidates(
            workStore,
            previous ? diffRevalidationState(previous, current) : current
          )
        })
      } catch (error) {
        const rejected = Promise.reject(error)
        try {
          waitUntil(rejected)
        } catch {
          rejected.catch(console.error)
        }
        return
      }
      if (result !== false) {
        try {
          waitUntil(result)
        } catch {
          result.catch(console.error)
        }
      }
    } finally {
      tracker?.leave()
    }
  }

  public scheduleRevalidationsOnClose(workStore: WorkStore): void {
    if (
      !this.waitUntil ||
      this.initialOnCloseError ||
      this.isRequestClosed ||
      this.revalidateOnClose ||
      this.deferredRevalidateWorkStore
    ) {
      return
    }

    const snapshot = captureAsyncContext()
    const tracker = getDeferredCloseTracker(this.waitUntil)

    if (tracker && tracker.enter()) {
      this.deferredCloseTracker = tracker
      this.deferredRevalidateWorkStore = workStore
      this.deferredRevalidateSnapshot = snapshot
      return
    }

    // Register before the handler returns. The internal Edge adapter captures
    // its waitUntil promises at that point.
    this.waitUntil(
      new Promise<void>((resolve, reject) => {
        this.revalidateOnClose = () => {
          try {
            const previous = this.executedRevalidations
            this.executedRevalidations = undefined
            const result = runInCapturedAsyncContext(snapshot, () => {
              if (!hasPendingRevalidations(workStore)) {
                return false
              }
              // Capture synchronously at close, before after() callbacks start.
              // Their existing completion flush handles callback revalidations.
              const current = cloneRevalidationState(workStore)
              return executeRevalidates(
                workStore,
                previous ? diffRevalidationState(previous, current) : current
              )
            })
            resolve(result || undefined)
          } catch (error) {
            reject(error)
          }
        }
      })
    )
  }

  public executeRevalidations(workStore: WorkStore): false | Promise<void> {
    const result = executeRevalidates(workStore)

    this.scheduleRevalidationsOnClose(workStore)
    if (this.revalidateOnClose || this.deferredRevalidateWorkStore) {
      this.executedRevalidations = hasPendingRevalidations(workStore)
        ? cloneRevalidationState(workStore)
        : undefined
    }

    return result
  }

  public after(task: AfterTask, workUnitStore: WorkUnitStore): void {
    if (this.initialOnCloseError) {
      throw new InvariantError(
        `An onClose call failed, which means after() can't work correctly.`,
        { cause: this.initialOnCloseError.error }
      )
    }

    // Save the workUnitStore so we can switch its phase later.
    if (!this.workUnitStores) {
      this.workUnitStores = new Set()
    }
    this.workUnitStores.add(workUnitStore)

    if (isThenable(task)) {
      this.addThenable(task)
    } else if (typeof task === 'function') {
      // TODO(after): implement tracing
      this.addCallback(task, workUnitStore)
    } else {
      throw new Error('`after()`: Argument must be a promise or a function')
    }
  }

  private addThenable(thenable: PromiseLike<any>) {
    if (!this.waitUntil) {
      errorWaitUntilNotAvailable()
    }
    this.waitUntil(
      new Promise<void>((resolve) => {
        thenable.then(
          () => {
            resolve()
          },
          (error) => {
            resolve()
            this.reportTaskError('promise', error)
          }
        )
      })
    )
  }

  private addCallback(callback: AfterCallback, workUnitStore: WorkUnitStore) {
    // if something is wrong, throw synchronously, bubbling up to the `after` callsite.
    if (!this.waitUntil) {
      errorWaitUntilNotAvailable()
    }

    const afterTaskStore = afterTaskAsyncStorage.getStore()

    // This is used for checking if request APIs can be called inside `after`.
    // Note that we need to check the phase in which the *topmost* `after` was called (which should be "action"),
    // not the current phase (which might be "after" if we're in a nested after).
    // Otherwise, we might allow `after(() => headers())`, but not `after(() => after(() => headers()))`.
    const rootTaskSpawnPhase = afterTaskStore
      ? afterTaskStore.rootTaskSpawnPhase // nested after
      : workUnitStore.phase // topmost after

    // this should only happen once.
    if (!this.runCallbacksOnClosePromise) {
      this.runCallbacksOnClosePromise = this.runCallbacksOnClose()
      this.waitUntil(this.runCallbacksOnClosePromise)
    }

    // Bind the callback to the current execution context (i.e. preserve all currently available ALS-es).
    // We do this because we want all of these to be equivalent in every regard except timing:
    //   after(() => x())
    //   after(x())
    //   await x()
    const wrappedCallback = bindSnapshot(
      // WARNING: Don't make this a named function. It must be anonymous.
      // See: https://github.com/facebook/react/pull/34911
      async () => {
        try {
          // A callback registered after close missed the earlier phase change.
          workUnitStore.phase = 'after'
          await afterTaskAsyncStorage.run({ rootTaskSpawnPhase }, () =>
            callback()
          )
        } catch (error) {
          this.reportTaskError('function', error)
        }
      }
    )

    if (!this.callbackQueue) {
      this.callbackQueue = new PromiseQueue()
      this.callbackQueue.pause()
    }
    this.callbackQueue.add(wrappedCallback)
  }

  private async runCallbacksOnClose() {
    if (!this.isRequestClosed) {
      await new Promise<void>((resolve) => this.onClose(resolve))
    } else {
      // The request is already closed.
      // Avoid running the callbacks too quickly to prevent userspace from
      // e.g. relying on `after` being microtasky somewhere.
      await new Promise<void>((resolve) => scheduleImmediate(resolve))
    }
    return this.runCallbacks()
  }

  private async runCallbacks(): Promise<void> {
    if (!this.callbackQueue || this.callbackQueue.size === 0) return

    const workStore = workAsyncStorage.getStore()
    if (!workStore) {
      throw new InvariantError('Missing workStore in AfterContext.runCallbacks')
    }

    const callbackQueue = this.callbackQueue
    return withExecuteRevalidates(workStore, () => {
      callbackQueue.start()
      return callbackQueue.onIdle()
    })
  }

  private reportTaskError(taskKind: 'promise' | 'function', error: unknown) {
    // TODO(after): this is fine for now, but will need better intergration with our error reporting.
    // TODO(after): should we log this if we have a onTaskError callback?
    console.error(
      taskKind === 'promise'
        ? `A promise passed to \`after()\` rejected:`
        : `An error occurred in a function passed to \`after()\`:`,
      error
    )
    if (this.onTaskError) {
      // this is very defensive, but we really don't want anything to blow up in an error handler
      try {
        this.onTaskError?.(error)
      } catch (handlerError) {
        console.error(
          new InvariantError(
            '`onTaskError` threw while handling an error thrown from an `after` task',
            {
              cause: handlerError,
            }
          )
        )
      }
    }
  }
}

function errorWaitUntilNotAvailable(): never {
  throw new Error(
    '`after()` will not work correctly, because `waitUntil` is not available in the current environment.'
  )
}
