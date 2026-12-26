import type { Readable } from 'node:stream'
import type {
  PrerenderStore,
  RequestStore,
} from './work-unit-async-storage.external'

// Timers scheduled during a render (e.g. a data library's cache garbage
// collection timeout) capture the render's work unit store through
// AsyncLocalStorage, and keep it alive until they fire, which can be minutes
// after the render has ended. The helpers below drop a store's references to
// render state that is no longer needed, so that the timers don't retain it.

type Mutable<T> = { -readonly [K in keyof T]: T[K] }

/**
 * Releases the render state of prerender stores whose renders have settled,
 * and empties the list, so that calling this again is a no-op. Only nullable
 * fields are cleared, and aborted signals are replaced with equivalent ones, so
 * a late reader (e.g. a timer callback) still sees an aborted render, and APIs
 * that hang until the render is aborted still reject.
 *
 * Clearing `resumeDataCache` and `stagedRendering` can change what a late
 * `'use cache'` call does: it no longer finds its entry or a hanging marker in
 * the resume data cache, so it runs (or reads from its cache handler) instead,
 * and it no longer waits for a render stage, which in a finished render might
 * never come. This is acceptable because the render has finished, so the
 * result of a late call is discarded either way. Keeping these fields would
 * retain most of what this function releases.
 */
export function releasePrerenderStores(stores: Array<PrerenderStore>): void {
  for (const store of stores.splice(0)) {
    switch (store.type) {
      case 'prerender': {
        const released: Mutable<typeof store> = store
        replaceAbortedSignals(released)
        released.resumeDataCache = null
        released.cacheSignal = null
        released.dynamicTracking = null
        released.stagedRendering = null
        released.prerenderDataTracking = null
        released.varyParamsAccumulator = null
        break
      }
      case 'prerender-runtime': {
        const released: Mutable<typeof store> = store
        replaceAbortedSignals(released)
        released.resumeDataCache = null
        released.cacheSignal = null
        released.dynamicTracking = null
        released.stagedRendering = null
        released.varyParamsAccumulator = null
        break
      }
      case 'prerender-client':
      case 'validation-client': {
        const released: Mutable<typeof store> = store
        replaceAbortedSignals(released)
        released.resumeDataCache = null
        released.cacheSignal = null
        released.dynamicTracking = null
        released.varyParamsAccumulator = null
        break
      }
      case 'prerender-legacy':
        break
      default:
        store satisfies never
    }
  }
}

/**
 * The abort reason of a finished render is usually an error that was created
 * during the render. Until its stack is formatted, V8 keeps the stack's frames,
 * and through them the closures of the render. An aborted controller or signal
 * is therefore replaced with a new aborted one, so that a late reader still
 * sees an aborted render, but the original reason is no longer reachable from
 * the store. One that is not aborted is kept as it is.
 */
function replaceAbortedSignals(store: {
  controller: AbortController
  renderSignal: AbortSignal
}): void {
  const sharesSignal = store.renderSignal === store.controller.signal
  if (store.controller.signal.aborted) {
    store.controller = createAbortedController()
  }
  if (sharesSignal) {
    store.renderSignal = store.controller.signal
  } else if (store.renderSignal.aborted) {
    store.renderSignal = createAbortedController().signal
  }
}

function createAbortedController(): AbortController {
  const controller = new AbortController()
  controller.abort()
  // Format the new reason's stack right away, so that its frames don't retain
  // the closures that released the store.
  void controller.signal.reason.stack
  return controller
}

/**
 * Releases the request store's resume data cache and cache signal once the
 * request's Flight stream has closed, which it does after it ends, errors, or
 * is destroyed (e.g. when the client disconnects). They must stay in place
 * until then, because the Flight render can still read them in its Dynamic
 * stage.
 */
export function releaseRequestStoreCachesOnClose(
  flightStream: Readable,
  requestStore: RequestStore
): void {
  flightStream.once('close', () => {
    requestStore.resumeDataCache = null
    requestStore.cacheSignal = null
  })
}
