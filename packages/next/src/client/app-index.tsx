import './app-globals'
import ReactDOMClient from 'react-dom/client'
import React from 'react'
// TODO: Explicitly import from client.browser
// eslint-disable-next-line import/no-extraneous-dependencies
import {
  createFromReadableStream as createFromReadableStreamBrowser,
  createFromFetch as createFromFetchBrowser,
} from 'react-server-dom-webpack/client'
import { HeadManagerContext } from '../shared/lib/head-manager-context.shared-runtime'
import { onRecoverableError } from './react-client-callbacks/on-recoverable-error'
import {
  onCaughtError,
  onUncaughtError,
} from './react-client-callbacks/error-boundary-callbacks'
import { callServer } from './app-call-server'
import { findSourceMapURL } from './app-find-source-map-url'
import {
  type AppRouterActionQueue,
  createMutableActionQueue,
} from './components/app-router-instance'
import AppRouter from './components/app-router'
import type { InitialRSCPayload } from '../shared/lib/app-router-types'
import { createInitialRouterState } from './components/router-reducer/create-initial-router-state'
import { MissingSlotContext } from '../shared/lib/app-router-context.shared-runtime'
import type { StaticIndicatorState } from './dev/hot-reloader/app/hot-reloader-app'
import { createInitialRSCPayloadFromFallbackPrerender } from './flight-data-helpers'
import { getDeploymentId } from '../shared/lib/deployment-id'
import { setNavigationBuildId } from './navigation-build-id'
import type { ClientInstrumentationModules } from './router-transition-types'
import { initializeRouterTransitionModules } from './components/router-transition'

/// <reference types="react-dom/experimental" />

const createFromReadableStream =
  createFromReadableStreamBrowser as (typeof import('react-server-dom-webpack/client.browser'))['createFromReadableStream']
const createFromFetch =
  createFromFetchBrowser as (typeof import('react-server-dom-webpack/client.browser'))['createFromFetch']

const appElement: HTMLElement | Document = document

// Instant Navigation Testing API: captured once at module init. When truthy,
// this is the fetch promise for the static RSC payload (set by an injected
// <script> tag in the static shell HTML).
const instantTestStaticFetch: Promise<Response> | undefined =
  self.__next_instant_test
    ? (self.__next_instant_test as unknown as Promise<Response>)
    : undefined

const encoder = new TextEncoder()

let initialServerDataBuffer: (string | Uint8Array)[] | undefined = undefined
let initialServerDataWriter: ReadableStreamDefaultController | undefined =
  undefined
let initialServerDataLoaded = false
let initialServerDataFlushed = false

// With Cached Navigations, we keep the initial Flight stream's bytes as we
// hand them to React, so hydration can cut a shell from them. We only do this
// when hydration decodes this stream, not a fetched payload. We record chunks
// until the stream is flushed, and hydration keeps its own reference. Each
// lets go of the chunks when it's done.
let initialServerDataChunks: Array<Uint8Array> | null =
  process.env.__NEXT_CACHE_COMPONENTS &&
  process.env.__NEXT_EXPERIMENTAL_CACHED_NAVIGATIONS &&
  !instantTestStaticFetch &&
  // @ts-expect-error
  !window.__NEXT_CLIENT_RESUME
    ? []
    : null
let initialServerDataChunksForHydration = initialServerDataChunks

let initialFormStateData: null | any = null

type FlightSegment =
  | [isBootStrap: 0]
  | [isNotBootstrap: 1, responsePartial: string]
  | [isFormState: 2, formState: any]
  | [isBinary: 3, responseBase64Partial: string]

type NextFlight = Omit<Array<FlightSegment>, 'push'> & {
  push: (seg: FlightSegment) => void
}

declare global {
  // If you're working in a browser environment
  interface Window {
    /**
     * request ID, dev-only
     */
    __next_r?: string
    __next_f: NextFlight
  }
}

function nextServerDataCallback(seg: FlightSegment): void {
  if (seg[0] === 0) {
    initialServerDataBuffer = []
  } else if (seg[0] === 1) {
    if (!initialServerDataBuffer)
      throw new Error('Unexpected server data: missing bootstrap script.')

    const chunk = encoder.encode(seg[1])
    if (initialServerDataChunks !== null) {
      initialServerDataChunks.push(chunk)
    }
    if (initialServerDataWriter) {
      initialServerDataWriter.enqueue(chunk)
    } else {
      initialServerDataBuffer.push(chunk)
    }
  } else if (seg[0] === 2) {
    initialFormStateData = seg[1]
  } else if (seg[0] === 3) {
    if (!initialServerDataBuffer)
      throw new Error('Unexpected server data: missing bootstrap script.')

    // Decode the base64 string back to binary data.
    const binaryString = atob(seg[1])
    const decodedChunk = new Uint8Array(binaryString.length)
    for (var i = 0; i < binaryString.length; i++) {
      decodedChunk[i] = binaryString.charCodeAt(i)
    }
    if (initialServerDataChunks !== null) {
      initialServerDataChunks.push(decodedChunk)
    }

    if (initialServerDataWriter) {
      initialServerDataWriter.enqueue(decodedChunk)
    } else {
      initialServerDataBuffer.push(decodedChunk)
    }
  }
}

function isStreamErrorOrUnfinished(ctr: ReadableStreamDefaultController) {
  // If `desiredSize` is null, it means the stream is closed or errored. If it is lower than 0, the stream is still unfinished.
  return ctr.desiredSize === null || ctr.desiredSize < 0
}

// There might be race conditions between `nextServerDataRegisterWriter` and
// `DOMContentLoaded`. The former will be called when React starts to hydrate
// the root, the latter will be called when the DOM is fully loaded.
// For streaming, the former is called first due to partial hydration.
// For non-streaming, the latter can be called first.
// Hence, we use two variables `initialServerDataLoaded` and
// `initialServerDataFlushed` to make sure the writer will be closed and
// `initialServerDataBuffer` will be cleared in the right time.
function nextServerDataRegisterWriter(ctr: ReadableStreamDefaultController) {
  if (initialServerDataBuffer) {
    initialServerDataBuffer.forEach((val) => {
      ctr.enqueue(typeof val === 'string' ? encoder.encode(val) : val)
    })
    if (initialServerDataLoaded && !initialServerDataFlushed) {
      // Instant Navigation Testing API: don't close or error the inline
      // Flight stream. The static shell has no inline Flight data, so the
      // stream is empty. Closing it would cause React to log an error about
      // missing data. Leaving it open lets React treat any holes as
      // "still suspended." Hydration uses the separately fetched RSC payload
      // (self.__next_instant_test), not this stream.
      if (isStreamErrorOrUnfinished(ctr)) {
        if (!instantTestStaticFetch) {
          ctr.error(
            new Error(
              'The connection to the page was unexpectedly closed, possibly due to the stop button being clicked, loss of Wi-Fi, or an unstable internet connection.'
            )
          )
        }
      } else {
        ctr.close()
      }
      initialServerDataFlushed = true
      initialServerDataBuffer = undefined
      initialServerDataChunks = null
    }
  }

  initialServerDataWriter = ctr
}

let stopFlightTemplateCollector: (() => void) | null = null

// When `DOMContentLoaded`, we can close all pending writers to finish hydration.
const DOMContentLoaded = function () {
  // Must run before the writer is closed, otherwise a payload the observer has
  // not delivered yet would be dropped.
  if (stopFlightTemplateCollector !== null) {
    stopFlightTemplateCollector()
    stopFlightTemplateCollector = null
  }
  if (initialServerDataWriter && !initialServerDataFlushed) {
    initialServerDataWriter.close()
    initialServerDataFlushed = true
    initialServerDataBuffer = undefined
    initialServerDataChunks = null
  }
  initialServerDataLoaded = true
}

// Kept in sync with `FLIGHT_DATA_ATTRIBUTE` in
// packages/next/src/server/app-render/use-flight-response.tsx
const FLIGHT_TEMPLATE_SELECTOR = 'template[data-next-flight]'

/**
 * With `experimental.externalBrowserRuntime` the server writes each Flight
 * payload as an inert `<template>` instead of an inline `<script>`, so that a
 * Content-Security-Policy does not need `unsafe-inline`. Nothing executes those
 * templates, so we collect them here: once for whatever the parser has already
 * produced, then continuously as the rest of the document streams in.
 *
 * This deliberately lives in the client bundle rather than in the shared browser
 * runtime asset. This module is the only consumer of the payload queue and it
 * closes the stream on `DOMContentLoaded`, which `async` scripts do not block —
 * collecting from a separate async script would race that close and drop data.
 *
 * Returns a function that performs a final sweep and stops observing.
 */
function createFlightTemplateCollector(): () => void {
  const handled = new WeakSet<Element>()

  function handle(element: Element) {
    if (handled.has(element)) {
      return
    }
    handled.add(element)

    const payload = element.getAttribute('data-next-flight')
    if (payload === null) {
      return
    }
    nextServerDataCallback(JSON.parse(payload) as FlightSegment)
  }

  // `querySelectorAll` yields document order, which is the order the server
  // wrote the payloads in. The bootstrap payload is written first, so it is
  // always handled before any data payload.
  function collect(root: ParentNode) {
    root.querySelectorAll(FLIGHT_TEMPLATE_SELECTOR).forEach(handle)
  }

  collect(document)

  const observer = new MutationObserver((records) => {
    for (const record of records) {
      record.addedNodes.forEach((node) => {
        if (node.nodeType !== Node.ELEMENT_NODE) {
          return
        }
        const element = node as Element
        if (element.matches(FLIGHT_TEMPLATE_SELECTOR)) {
          handle(element)
        } else {
          // The parser can append a subtree that contains the template.
          collect(element)
        }
      })
    }
  })
  observer.observe(document.documentElement, { childList: true, subtree: true })

  return function stop() {
    collect(document)
    observer.disconnect()
  }
}

// It's possible that the DOM is already loaded.
if (document.readyState === 'loading') {
  document.addEventListener('DOMContentLoaded', DOMContentLoaded, false)
} else {
  // Delayed in marco task to ensure it's executed later than hydration
  setTimeout(DOMContentLoaded)
}

const nextServerDataLoadingGlobal = (self.__next_f = self.__next_f || [])

// Consume all buffered chunks and clear the global data array right after to release memory.
// Otherwise it will be retained indefinitely.
nextServerDataLoadingGlobal.forEach(nextServerDataCallback)
nextServerDataLoadingGlobal.length = 0

// Patch its push method so subsequent chunks are handled (but not actually pushed to the array).
nextServerDataLoadingGlobal.push = nextServerDataCallback

if (process.env.__NEXT_EXTERNAL_BROWSER_RUNTIME) {
  stopFlightTemplateCollector = createFlightTemplateCollector()
}

const readable: ReadableStream<Uint8Array> = new ReadableStream({
  start(controller) {
    nextServerDataRegisterWriter(controller)
  },
})
if (process.env.NODE_ENV !== 'production') {
  // @ts-expect-error
  readable.name = 'hydration'
}

type DebugChannel = { readable?: ReadableStream; writable?: WritableStream }

/** Where the initial Flight payload is read from. */
type InitialPayloadSources = {
  readonly readable: ReadableStream<Uint8Array>
  readonly staticFetch: Promise<Response> | undefined
  readonly resumeFetch: Promise<Response> | undefined
}

function decodeInitialServerResponse(
  sources: InitialPayloadSources,
  debugChannel: DebugChannel | undefined
): Promise<InitialRSCPayload> {
  const { staticFetch, resumeFetch } = sources
  if (staticFetch) {
    // Instant Navigation Testing API: hydrate from the static RSC payload
    // fetch kicked off by an injected <script> tag, instead of the inline
    // Flight data (which is not present in the static shell).
    return Promise.resolve(
      createFromFetch<InitialRSCPayload>(staticFetch, {
        callServer,
        findSourceMapURL,
        debugChannel,
        // The static fetch response is a partial stream (static-only Flight
        // data with no dynamic content). Allow it to close without error so
        // React treats dynamic holes as still-suspended rather than
        // triggering error recovery.
        unstable_allowPartialStream: true,
      })
    ).then(async (initialRSCPayload) => {
      return createInitialRSCPayloadFromFallbackPrerender(
        await staticFetch,
        initialRSCPayload
      )
    })
  }

  if (resumeFetch) {
    return Promise.resolve(
      createFromFetch<InitialRSCPayload>(resumeFetch, {
        callServer,
        findSourceMapURL,
        debugChannel,
      })
    ).then(async (fallbackInitialRSCPayload) =>
      createInitialRSCPayloadFromFallbackPrerender(
        await resumeFetch,
        fallbackInitialRSCPayload
      )
    )
  }

  return createFromReadableStream<InitialRSCPayload>(sources.readable, {
    callServer,
    findSourceMapURL,
    debugChannel,
    startTime: 0,
  })
}

const clientResumeFetch: Promise<Response> | undefined =
  // @ts-expect-error
  window.__NEXT_CLIENT_RESUME || undefined

let initialPayloadSources: InitialPayloadSources = {
  readable,
  staticFetch: instantTestStaticFetch,
  resumeFetch: clientResumeFetch,
}

let debugChannel: DebugChannel | undefined

// A copy of the initial payload to decode without a debug channel. The dev
// server sends the payload's debug info over the HMR WebSocket, and React waits
// for it before it resolves elements. If that socket can't connect, e.g.
// because the dev server rejected this page's origin, `hydrate` decodes this
// copy instead. Otherwise it's released once the socket connects.
let fallbackPayloadSources: InitialPayloadSources | undefined

if (
  process.env.__NEXT_DEV_SERVER &&
  process.env.__NEXT_REACT_DEBUG_CHANNEL &&
  typeof window !== 'undefined'
) {
  const { createDebugChannel } =
    // TODO(browser-variant): migrate to a .ts/.browser.ts split so the browser bundle drops the server branch; see scripts/generate-browser-variant-aliases.mjs
    // ast-grep-ignore: no-typeof-window-require-tsx
    require('./dev/debug-channel') as typeof import('./dev/debug-channel')

  debugChannel = createDebugChannel(undefined)

  const [primaryReadable, fallbackReadable] = readable.tee()
  // @ts-expect-error
  primaryReadable.name = 'hydration'
  initialPayloadSources = {
    readable: primaryReadable,
    staticFetch: instantTestStaticFetch,
    resumeFetch: clientResumeFetch,
  }
  // Clone the responses before the primary decode reads their bodies.
  fallbackPayloadSources = {
    readable: fallbackReadable,
    staticFetch: instantTestStaticFetch?.then((response) => response.clone()),
    resumeFetch: clientResumeFetch?.then((response) => response.clone()),
  }
}

const initialServerResponse = decodeInitialServerResponse(
  initialPayloadSources,
  debugChannel
)

/** Releases the buffered copy of the initial payload. */
function releasePayloadSources(sources: InitialPayloadSources) {
  const ignore = () => {}
  sources.readable.cancel().catch(ignore)
  for (const response of [sources.staticFetch, sources.resumeFetch]) {
    response?.then((r) => r.body?.cancel(), ignore).catch(ignore)
  }
}

/**
 * Resolves with the initial payload. Decodes the copy without debug info if
 * the HMR WebSocket fails before it ever connected, see
 * `fallbackPayloadSources`.
 */
function getInitialServerResponse(): Promise<InitialRSCPayload> {
  if (process.env.__NEXT_DEV_SERVER) {
    const fallback = fallbackPayloadSources
    fallbackPayloadSources = undefined
    if (fallback) {
      const { waitForInitialHmrConnection } =
        require('./dev/hot-reloader/app/web-socket') as typeof import('./dev/hot-reloader/app/web-socket')

      let settled = false
      initialServerResponse.then(
        () => {
          settled = true
        },
        () => {
          settled = true
        }
      )

      return Promise.race([
        initialServerResponse,
        waitForInitialHmrConnection().then((connected) => {
          if (connected || settled) {
            releasePayloadSources(fallback)
            // Keep waiting for the decode with debug info.
            return new Promise<InitialRSCPayload>(() => {})
          }
          return decodeInitialServerResponse(fallback, undefined)
        }),
      ])
    }
    return initialServerResponse
  } else {
    return initialServerResponse
  }
}

function ServerRoot({
  initialRSCPayload,
  actionQueue,
  webSocket,
  staticIndicatorState,
}: {
  initialRSCPayload: InitialRSCPayload
  actionQueue: AppRouterActionQueue
  webSocket: WebSocket | undefined
  staticIndicatorState: StaticIndicatorState | undefined
}): React.ReactNode {
  const router = (
    <AppRouter
      actionQueue={actionQueue}
      globalErrorState={initialRSCPayload.G}
      webSocket={webSocket}
      staticIndicatorState={staticIndicatorState}
    />
  )

  if (process.env.NODE_ENV === 'development' && initialRSCPayload.m) {
    // We provide missing slot information in a context provider only during development
    // as we log some additional information about the missing slots in the console.
    return (
      <MissingSlotContext value={initialRSCPayload.m}>
        {router}
      </MissingSlotContext>
    )
  }

  return router
}

const StrictModeIfEnabled = process.env.__NEXT_STRICT_MODE_APP
  ? React.StrictMode
  : React.Fragment

function Root({ children }: React.PropsWithChildren<{}>) {
  if (process.env.__NEXT_DEV_SERVER) {
    // eslint-disable-next-line react-hooks/rules-of-hooks -- `__NEXT_DEV_SERVER` is a build-time constant
    React.useEffect(() => {
      const { onAppHydrated } =
        require('./dev/hot-reloader/hmr-connection-error') as typeof import('./dev/hot-reloader/hmr-connection-error')
      onAppHydrated()
    }, [])
  }

  if (process.env.__NEXT_TEST_MODE) {
    // eslint-disable-next-line react-hooks/rules-of-hooks
    React.useEffect(() => {
      window.__NEXT_HYDRATED = true
      window.__NEXT_HYDRATED_AT = performance.now()
      window.__NEXT_HYDRATED_CB?.()
    }, [])
  }

  return children
}

const enableTransitionIndicator = process.env.__NEXT_TRANSITION_INDICATOR

function noDefaultTransitionIndicator() {
  return () => {}
}

const reactRootOptions: ReactDOMClient.RootOptions = {
  onDefaultTransitionIndicator: enableTransitionIndicator
    ? // TODO: Compose default with user-configureable (e.g. nprogress)
      undefined
    : noDefaultTransitionIndicator,
  onRecoverableError,
  onCaughtError,
  onUncaughtError,
}

export async function hydrate(
  instrumentationModules: ClientInstrumentationModules
) {
  let staticIndicatorState: StaticIndicatorState | undefined
  let webSocket: WebSocket | undefined

  if (process.env.__NEXT_DEV_SERVER) {
    const { createWebSocket } =
      require('./dev/hot-reloader/app/web-socket') as typeof import('./dev/hot-reloader/app/web-socket')
    const { deferHmrConnectionErrorUntilHydrated } =
      require('./dev/hot-reloader/hmr-connection-error') as typeof import('./dev/hot-reloader/hmr-connection-error')

    deferHmrConnectionErrorUntilHydrated()
    staticIndicatorState = { pathname: null, appIsrManifest: null }
    webSocket = createWebSocket(staticIndicatorState)
  }

  const initialRSCPayload = await getInitialServerResponse()

  // Initialize the offline module to register browser event listeners
  // (offline/online) before any components hydrate.
  if (process.env.__NEXT_USE_OFFLINE) {
    require('./components/offline') as typeof import('./components/offline')
  }

  // setNavigationBuildId should be called only once, during JS initialization
  // and before any components have hydrated.
  if (initialRSCPayload.b) {
    setNavigationBuildId(initialRSCPayload.b!)
  } else {
    setNavigationBuildId(getDeploymentId()!)
  }

  initializeRouterTransitionModules(instrumentationModules)

  const initialTimestamp = Date.now()
  const initialRSCPayloadChunks = initialServerDataChunksForHydration
  initialServerDataChunksForHydration = null
  const actionQueue: AppRouterActionQueue = createMutableActionQueue(
    createInitialRouterState({
      navigatedAt: initialTimestamp,
      initialRSCPayload,
      initialRSCPayloadChunks,
      location: window.location,
    })
  )

  const reactEl = (
    <StrictModeIfEnabled>
      <HeadManagerContext.Provider value={{ appDir: true }}>
        <Root>
          <ServerRoot
            initialRSCPayload={initialRSCPayload}
            actionQueue={actionQueue}
            webSocket={webSocket}
            staticIndicatorState={staticIndicatorState}
          />
        </Root>
      </HeadManagerContext.Provider>
    </StrictModeIfEnabled>
  )

  if (document.documentElement.id === '__next_error__') {
    let element = reactEl
    // Server rendering failed, fall back to client-side rendering
    if (process.env.NODE_ENV !== 'production') {
      const { RootLevelDevOverlayElement } =
        require('../next-devtools/userspace/app/client-entry') as typeof import('../next-devtools/userspace/app/client-entry')

      // Note this won't cause hydration mismatch because we are doing CSR w/o hydration
      element = (
        <RootLevelDevOverlayElement>{element}</RootLevelDevOverlayElement>
      )
    }

    ReactDOMClient.createRoot(appElement, reactRootOptions).render(element)
  } else {
    React.startTransition(() => {
      ReactDOMClient.hydrateRoot(appElement, reactEl, {
        ...reactRootOptions,
        formState: initialFormStateData,
      })
    })
  }

  // TODO-APP: Remove this logic when Float has GC built-in in development.
  if (process.env.__NEXT_DEV_SERVER) {
    const { linkGc } =
      require('./app-link-gc') as typeof import('./app-link-gc')
    linkGc()
  }
}
