/**
 * Shared protocol logic for both child_process and worker_threads child files.
 *
 * The only difference between the two child variants is how they send/receive
 * messages and how they "exit" (remove the listener vs process.exit). This
 * module captures all the shared logic: module loading, method execution,
 * setup/teardown orchestration, and error serialization.
 */
import {
  CHILD_MESSAGE_INITIALIZE,
  CHILD_MESSAGE_CALL,
  CHILD_MESSAGE_END,
  CHILD_MESSAGE_NOTIFY,
  PARENT_MESSAGE_OK,
  PARENT_MESSAGE_CLIENT_ERROR,
  PARENT_MESSAGE_SETUP_ERROR,
  PARENT_MESSAGE_READY,
  PARENT_MESSAGE_LOAD_ERROR,
  type ChildMessage,
} from './types'

/** Transport abstraction: how the child sends messages back to the parent */
export interface ChildTransport {
  send(message: unknown[]): void
  /** Called when the child should stop listening (e.g. after END) */
  disconnect(): void
}

/**
 * Create a message listener that handles the parent→child protocol.
 *
 * Call the returned function with each incoming `ChildMessage`. It handles
 * INITIALIZE, CALL, END, and NOTIFY internally, using the provided `transport` to
 * reply.
 *
 * An optional `onInitialize` hook is called after INITIALIZE, before any CALL.
 */
export function createMessageHandler(
  transport: ChildTransport,
  onInitialize?: (message: ChildMessage) => void
): (message: ChildMessage) => void {
  /** The loaded worker module (set during INITIALIZE) */
  let main: any = null

  /**
   * Whether `setup()` has settled. Until then, NOTIFY payloads are held back
   * (only the latest one, since they describe current state) so `onNotify()`
   * never runs against a module that isn't set up yet.
   */
  let initialized = false
  let pendingNotification: { payload: unknown } | null = null

  function markInitialized(): void {
    initialized = true
    const pending = pendingNotification
    pendingNotification = null
    if (pending) notify(pending.payload)
  }

  function isPromise(value: unknown): value is Promise<unknown> {
    return (
      !!value &&
      (typeof value === 'object' || typeof value === 'function') &&
      typeof (value as { then?: unknown }).then === 'function'
    )
  }

  function reportSuccess(requestId: number, result: unknown): void {
    try {
      transport.send([PARENT_MESSAGE_OK, requestId, result])
    } catch (err) {
      // The result can't be serialized (e.g. a BigInt or circular data for a
      // child process, a function for a worker thread). Fail only this call;
      // the worker and its other calls are fine.
      reportClientError(requestId, err)
    }
  }

  /** Normalize an unknown thrown value into a structured error descriptor */
  function normalizeError(error: unknown): {
    name: string
    message: string
    stack: string | undefined
  } {
    const err = error as Error
    return {
      name: err.constructor?.name ?? 'Error',
      message: err.message,
      stack: err.stack,
    }
  }

  function reportClientError(requestId: number, error: unknown): void {
    if (error == null) {
      error = new Error('"null" or "undefined" thrown')
    }
    const e = normalizeError(error)
    try {
      transport.send([
        PARENT_MESSAGE_CLIENT_ERROR,
        requestId,
        e.name,
        e.message,
        e.stack,
        // Extra properties of the original error (e.g. `code`, `digest`), or
        // a thrown non-object value (e.g. a string) itself.
        typeof error === 'object' ? { ...error } : error,
      ])
    } catch {
      // The error's extra properties can't be serialized (e.g. a function, or
      // circular data). Send what can always be serialized, so the call still
      // fails with its error instead of crashing the worker.
      transport.send([
        PARENT_MESSAGE_CLIENT_ERROR,
        requestId,
        String(e.name),
        String(e.message),
        e.stack === undefined ? undefined : String(e.stack),
        {},
      ])
    }
  }

  function reportInitializeError(error: unknown): void {
    const e = normalizeError(error ?? new Error('"null" or "undefined" thrown'))
    transport.send([PARENT_MESSAGE_SETUP_ERROR, e.name, e.message, e.stack])
  }

  function reportLoadError(error: unknown): void {
    const e = normalizeError(error ?? new Error('"null" or "undefined" thrown'))
    transport.send([PARENT_MESSAGE_LOAD_ERROR, e.name, e.message, e.stack])
  }

  /**
   * Call `fn` with `args` in `ctx`, routing the result (sync or async) to
   * `onSuccess` or `onError`.
   */
  function execFunction(
    fn: Function,
    ctx: any,
    args: unknown[],
    onSuccess: (result: unknown) => void,
    onError: (error: unknown) => void
  ): void {
    let result: unknown
    try {
      result = fn.apply(ctx, args)
    } catch (err) {
      onError(err)
      return
    }
    if (isPromise(result)) {
      result.then(onSuccess, onError)
    } else {
      onSuccess(result)
    }
  }

  /**
   * Load the worker module, run its setup() if present, and send READY.
   * Called once during INITIALIZE.
   */
  function initialize(workerPath: string, setupArgs: unknown[]): void {
    try {
      main = require(workerPath)
    } catch (err) {
      // Module not found, syntax error, etc. Report it as a load error (not a
      // setup error): the module isn't available, so the parent must not
      // dispatch CALLs to this worker.
      reportLoadError(err)
      return
    }

    if (!main.setup) {
      markInitialized()
      transport.send([PARENT_MESSAGE_READY])
      return
    }

    if (typeof main.setup !== 'function') {
      markInitialized()
      reportInitializeError(
        new TypeError(
          `Worker module exports a non-function "setup": ${typeof main.setup}`
        )
      )
      return
    }

    execFunction(
      main.setup,
      main,
      setupArgs,
      () => {
        markInitialized()
        transport.send([PARENT_MESSAGE_READY])
      },
      (error) => {
        // The worker keeps serving calls after a setup error, so it should
        // get notifications too.
        markInitialized()
        reportInitializeError(error)
      }
    )
  }

  function execMethod(
    requestId: number,
    method: string,
    args: unknown[]
  ): void {
    // The parent stops dispatching after a load error, but never let a stray
    // CALL crash the worker by dereferencing the missing module.
    if (main == null) {
      reportClientError(requestId, new Error('Worker module is not loaded'))
      return
    }

    let fn: unknown
    if (method === 'default') {
      fn = main.__esModule ? main['default'] : main
      if (typeof fn !== 'function') {
        reportClientError(
          requestId,
          new TypeError(`Worker default export is not a function: ${typeof fn}`)
        )
        return
      }
    } else {
      // Guard against prototype-chain traversal (e.g. "constructor", "__proto__",
      // "toString"). Only own properties of the module are callable.
      if (!Object.prototype.hasOwnProperty.call(main, method)) {
        reportClientError(
          requestId,
          new TypeError(`Worker has no own export named "${method}"`)
        )
        return
      }
      fn = main[method]
      if (typeof fn !== 'function') {
        reportClientError(
          requestId,
          new TypeError(
            `Worker export "${method}" is not a function: ${typeof fn}`
          )
        )
        return
      }
    }

    execFunction(
      fn as Function,
      main,
      args,
      (result) => reportSuccess(requestId, result),
      (error) => reportClientError(requestId, error)
    )
  }

  /**
   * Hand a NOTIFY payload to the module's `onNotify()` export. Notifications
   * are fire-and-forget: there's no reply, and a module without `onNotify`
   * (or one that failed to load) ignores them. A payload that arrives while
   * `setup()` is still pending is delivered once it settles; if several
   * arrive, only the latest is. Errors, including a rejected promise, are
   * logged rather than crashing the worker.
   */
  function notify(payload: unknown): void {
    if (!initialized) {
      pendingNotification = { payload }
      return
    }
    if (typeof main?.onNotify !== 'function') return
    const logError = (err: unknown) =>
      console.error('Worker onNotify() threw:', err)
    try {
      const result = main.onNotify(payload)
      if (isPromise(result)) result.then(undefined, logError)
    } catch (err) {
      logError(err)
    }
  }

  function end(): void {
    if (typeof main?.teardown !== 'function') {
      transport.disconnect()
      return
    }
    execFunction(
      main.teardown,
      main,
      [],
      () => transport.disconnect(),
      (error) => {
        console.error('Worker teardown() threw:', error)
        transport.disconnect()
      }
    )
  }

  // The message listener returned to the caller
  return function messageListener(message: ChildMessage): void {
    switch (message[0]) {
      case CHILD_MESSAGE_INITIALIZE:
        onInitialize?.(message)
        initialize(message[1], message[2])
        break
      case CHILD_MESSAGE_CALL:
        execMethod(message[1], message[2], message[3])
        break
      case CHILD_MESSAGE_END:
        end()
        break
      case CHILD_MESSAGE_NOTIFY:
        notify(message[1])
        break
      default:
        throw new TypeError(
          'Unexpected request from parent process: ' + (message as unknown[])[0]
        )
    }
  }
}
