'use client'

// TODO: Explicitly import from client.browser
// oxlint-disable-next-line import-js/no-extraneous-dependencies
import { createFromReadableStream as createFromReadableStreamBrowser } from 'react-server-dom-webpack/client'

import { fetch } from '../segment-cache/fetch'
import type {
  DynamicNavigationFlightResponse,
  FlightRouterState,
  NavigationFlightResponse,
} from '../../../shared/lib/app-router-types'

import {
  type NEXT_ROUTER_PREFETCH_HEADER,
  type NEXT_ROUTER_PREFETCH_STATIC,
  type NEXT_ROUTER_PREFETCH_RUNTIME_PREFETCH,
  type NEXT_ROUTER_PREFETCH_RUNTIME_SHELL,
  type NEXT_ROUTER_PREFETCH_RUNTIME_NAVIGATION,
  type NEXT_ROUTER_SEGMENT_PREFETCH_HEADER,
  NEXT_ROUTER_STATE_TREE_HEADER,
  NEXT_RSC_UNION_QUERY,
  NEXT_URL,
  RSC_HEADER,
  RSC_CONTENT_TYPE_HEADER,
  NEXT_HMR_REFRESH_HEADER,
  NEXT_HTML_REQUEST_ID_HEADER,
  NEXT_REQUEST_ID_HEADER,
} from '../app-router-headers'
import { callServer } from '../../app-call-server'
import { findSourceMapURL } from '../../app-find-source-map-url'
import { prepareFlightRouterStateForRequest } from '../../flight-data-helpers'
import type { PartialTransportData } from '../../../shared/lib/rsc-transport'
import { setCacheBustingSearchParam } from './set-cache-busting-search-param'
import { urlToUrlWithoutFlightMarker } from '../../route-params'
import type { NormalizedSearch } from '../segment-cache/cache-key'
import { getDeploymentId } from '../../../shared/lib/deployment-id'
import { getNavigationBuildId } from '../../navigation-build-id'
import { NEXT_NAV_DEPLOYMENT_ID_HEADER } from '../app-router-headers'
import { UnknownDynamicStaleTime } from '../segment-cache/bfcache'

const createFromReadableStream =
  createFromReadableStreamBrowser as (typeof import('react-server-dom-webpack/client.browser'))['createFromReadableStream']

let createDebugChannel:
  | typeof import('../../dev/debug-channel').createDebugChannel
  | undefined

if (process.env.__NEXT_DEV_SERVER && process.env.__NEXT_REACT_DEBUG_CHANNEL) {
  createDebugChannel = (
    require('../../dev/debug-channel') as typeof import('../../dev/debug-channel')
  ).createDebugChannel
}

export interface FetchServerResponseOptions {
  readonly flightRouterState: FlightRouterState
  readonly nextUrl: string | null
  readonly isHmrRefresh?: boolean
  readonly signal?: AbortSignal
}

type SpaFetchServerResponseResult = {
  transportData: PartialTransportData | null
  canonicalUrl: URL
  renderedSearch: NormalizedSearch
  couldBeIntercepted: boolean
  supportsPerSegmentPrefetching: boolean
  dynamicStaleTime: number
  /**
   * Whether the response body was marked partial (contains unresolved
   * dynamic holes), read from the leading isPartial byte. Always false when
   * Cache Components is disabled.
   */
  isResponsePartial: boolean
  /**
   * The decoded response. It can carry a prefetch response, written into the
   * segment cache by `bufferAndWriteNavigationResponse`.
   */
  flightResponse: NavigationFlightResponse
  /**
   * The response's bytes, when they were kept, so a shell can be cut from
   * them. Null otherwise.
   */
  responseChunks: Array<Uint8Array> | null
  debugInfo: Array<any> | null
  /**
   * Dev only: resolves once the server has flushed the shell-stage content to
   * the stream (or earlier, on a cache miss). The navigation defers revealing
   * the response (resolving its deferred RSCs) until this settles, so React
   * doesn't render a boundary's children before their row has been decoded and
   * commit a premature Suspense fallback. `null` outside the streaming dev
   * render.
   */
  revealAfter: Promise<void> | null
}

type MpaFetchServerResponseResult = string

export type FetchServerResponseResult =
  | MpaFetchServerResponseResult
  | SpaFetchServerResponseResult

export type RequestHeaders = {
  [RSC_HEADER]?: '1'
  [NEXT_ROUTER_STATE_TREE_HEADER]?: string
  [NEXT_URL]?: string
  [NEXT_ROUTER_PREFETCH_HEADER]?:
    | typeof NEXT_ROUTER_PREFETCH_STATIC
    | typeof NEXT_ROUTER_PREFETCH_RUNTIME_PREFETCH
    | typeof NEXT_ROUTER_PREFETCH_RUNTIME_SHELL
    | typeof NEXT_ROUTER_PREFETCH_RUNTIME_NAVIGATION
  [NEXT_ROUTER_SEGMENT_PREFETCH_HEADER]?: string
  'x-deployment-id'?: string
  [NEXT_HMR_REFRESH_HEADER]?: '1'
  // A header that is only added in test mode to assert on fetch priority
  'Next-Test-Fetch-Priority'?: RequestInit['priority']
  [NEXT_HTML_REQUEST_ID_HEADER]?: string // dev-only
  [NEXT_REQUEST_ID_HEADER]?: string // dev-only
}

function doMpaNavigation(url: string): FetchServerResponseResult {
  return urlToUrlWithoutFlightMarker(new URL(url, location.origin)).toString()
}

let isPageUnloading = false

if (typeof window !== 'undefined') {
  // Track when the page is unloading, e.g. due to reloading the page or
  // performing hard navigations. This allows us to suppress error logging when
  // the browser cancels in-flight requests during page unload.
  window.addEventListener('pagehide', () => {
    isPageUnloading = true
  })

  // Reset the flag on pageshow, e.g. when navigating back and the JavaScript
  // execution context is restored by the browser.
  window.addEventListener('pageshow', () => {
    isPageUnloading = false
  })
}

/**
 * Fetch the flight data for the provided url. Takes in the current router state
 * to decide what to render server-side.
 */
export async function fetchServerResponse(
  url: URL,
  options: FetchServerResponseOptions
): Promise<FetchServerResponseResult> {
  const { flightRouterState, nextUrl } = options

  const headers: RequestHeaders = {
    // Enable flight response
    [RSC_HEADER]: '1',
    // Provide the current router state
    [NEXT_ROUTER_STATE_TREE_HEADER]: prepareFlightRouterStateForRequest(
      flightRouterState,
      options.isHmrRefresh
    ),
  }

  if (process.env.NODE_ENV === 'development' && options.isHmrRefresh) {
    headers[NEXT_HMR_REFRESH_HEADER] = '1'
  }

  if (nextUrl) {
    headers[NEXT_URL] = nextUrl
  }

  // In static export mode, we need to modify the URL to request the .txt file,
  // but we should preserve the original URL for the canonical URL and error handling.
  const originalUrl = url

  try {
    if (process.env.NODE_ENV === 'production') {
      if (process.env.__NEXT_CONFIG_OUTPUT === 'export') {
        // In "output: export" mode, we can't rely on headers to distinguish
        // between HTML and RSC requests. Instead, we append an extra prefix
        // to the request.
        url = new URL(url)
        if (url.pathname.endsWith('/')) {
          url.pathname += 'index.txt'
        } else {
          url.pathname += '.txt'
        }
      }
    }

    const responsePromise = createFetch(url, headers, 'auto', options.signal)
    // With Cached Navigations, the response's bytes are kept as they're
    // decoded, so a shell can be cut from them.
    const responseChunks: Array<Uint8Array> | null = process.env
      .__NEXT_CACHE_COMPONENTS
      ? []
      : null
    // Start decoding before the response arrives, so React DevTools can show
    // the latency from the client to the server. Navigations only ever receive
    // live-render responses (per-segment prefetch responses, which omit some
    // fields, are decoded by the segment cache instead), so the decode is typed
    // as the live-render variant.
    const flightResponsePromise =
      decodeNavigationResponse<DynamicNavigationFlightResponse>(
        responsePromise,
        headers,
        // Only an HMR refresh can be superseded. Gated to the dev server
        // (where HMR runs) so the abort handling is eliminated from production
        // and `--debug-prerender` bundles regardless of the flag.
        process.env.__NEXT_DEV_SERVER &&
          process.env.__NEXT_SERVER_COMPONENTS_HMR_CANCELLATION
          ? options.signal
          : undefined,
        responseChunks
      )
    const res = await responsePromise

    // If the fetch succeeds while we're in the offline state, notify the
    // offline module so it can short-circuit the polling loop.
    if (process.env.__NEXT_USE_OFFLINE) {
      const { notifyOnline } =
        require('../offline') as typeof import('../offline')
      notifyOnline()
    }

    const responseUrl = urlToUrlWithoutFlightMarker(new URL(res.url))
    const canonicalUrl = res.redirected ? responseUrl : originalUrl

    const contentType = res.headers.get('content-type') || ''
    const interception = !!res.headers.get('vary')?.includes(NEXT_URL)
    let isFlightResponse = contentType.startsWith(RSC_CONTENT_TYPE_HEADER)

    if (process.env.NODE_ENV === 'production') {
      if (process.env.__NEXT_CONFIG_OUTPUT === 'export') {
        if (!isFlightResponse) {
          isFlightResponse = contentType.startsWith('text/plain')
        }
      }
    }

    // If fetch returns something different than flight response handle it like a mpa navigation
    // If the fetch was not 200, we also handle it like a mpa navigation
    if (!isFlightResponse || !res.ok || !res.body) {
      // in case the original URL came with a hash, preserve it before redirecting to the new URL
      if (url.hash) {
        responseUrl.hash = url.hash
      }

      return doMpaNavigation(responseUrl.toString())
    }

    // We may navigate to a page that requires a different Webpack runtime.
    // In prod, every page will have the same Webpack runtime.
    // In dev, the Webpack runtime is minimal for each page.
    // We need to ensure the Webpack runtime is updated before executing client-side JS of the new page.
    // TODO: This needs to happen in the Flight Client.
    // Or Webpack needs to include the runtime update in the Flight response as
    // a blocking script.
    if (process.env.NODE_ENV !== 'production' && !process.env.TURBOPACK) {
      await (
        require('../../dev/hot-reloader/app/hot-reloader-app') as typeof import('../../dev/hot-reloader/app/hot-reloader-app')
      ).waitForWebpackRuntimeHotUpdate()
    }

    const flightResponse = await flightResponsePromise

    if (
      (res.headers.get(NEXT_NAV_DEPLOYMENT_ID_HEADER) ?? flightResponse.b) !==
      getNavigationBuildId()
    ) {
      // The server build does not match the client build.
      return doMpaNavigation(res.url)
    }

    if (flightResponse.n !== undefined) {
      // The server responded with an MPA navigation URL instead of a
      // SPA payload.
      return doMpaNavigation(flightResponse.n)
    }

    return {
      transportData: flightResponse.t ?? null,
      canonicalUrl: canonicalUrl,
      // TODO: We should be able to read this from the rewrite header, not the
      // Flight response. Theoretically they should always agree, but there are
      // currently some cases where it's incorrect for interception routes. We
      // can always trust the value in the response body. However, per-segment
      // prefetch responses don't embed the value in the body; they rely on the
      // header alone. So we need to investigate why the header is sometimes
      // wrong for interception routes.
      renderedSearch: flightResponse.q as NormalizedSearch,
      couldBeIntercepted: interception,
      supportsPerSegmentPrefetching: flightResponse.S,
      dynamicStaleTime: flightResponse.d ?? UnknownDynamicStaleTime,
      isResponsePartial: res.isPartial,
      flightResponse,
      responseChunks: res.isPartial ? null : responseChunks,
      debugInfo:
        process.env.NODE_ENV !== 'production'
          ? (flightResponsePromise._debugInfo ?? null)
          : null,
      revealAfter:
        process.env.NODE_ENV !== 'production'
          ? (flightResponse._revealAfter ?? null)
          : null,
    }
  } catch (err) {
    if (
      process.env.__NEXT_DEV_SERVER &&
      process.env.__NEXT_SERVER_COMPONENTS_HMR_CANCELLATION &&
      options.signal?.aborted
    ) {
      throw err
    }

    // If the fetch rejected due to a network error, wait for connectivity
    // to be restored and then retry. checkOfflineError returns true for
    // network errors (and starts the polling loop); returns false for
    // intentional aborts/timeouts, which fall through to the MPA fallback.
    //
    // Note: when the user navigates multiple times while offline, each
    // navigation queues a separate retry here. Once connectivity returns,
    // all pending retries resume simultaneously. This is mitigated in PR 3
    // by reusing back-forward cache entries during offline navigation, which
    // avoids issuing new fetches in the first place.
    if (process.env.__NEXT_USE_OFFLINE && !isPageUnloading) {
      const { checkOfflineError, getOffline, waitForConnection } =
        require('../offline') as typeof import('../offline')
      if (checkOfflineError(err)) {
        const offline = getOffline()
        if (offline !== null) {
          await waitForConnection(offline)
        }
        return fetchServerResponse(url, options)
      }
    }

    if (!isPageUnloading) {
      console.error(
        `Failed to fetch RSC payload for ${originalUrl}. Falling back to browser navigation.`,
        err
      )
    }

    // If fetch fails handle it like a mpa navigation
    // TODO-APP: Add a test for the case where a CORS request fails, e.g. external url redirect coming from the response.
    // See https://github.com/vercel/next.js/issues/43605#issuecomment-1451617521 for a reproduction.
    return originalUrl.toString()
  }
}

// This is a subset of the standard Response type. We use a custom type for
// this so we can limit which details about the response leak into the rest of
// the codebase. For example, there's some custom logic for manually following
// redirects, so "redirected" in this type could be a composite of multiple
// browser fetch calls; however, this fact should not leak to the caller.
export type RSCResponse = {
  ok: boolean
  redirected: boolean
  headers: Headers
  body: ReadableStream<Uint8Array> | null
  status: number
  url: string
  // With Cache Components, whether the server marked the response as partial.
  // Always false without Cache Components.
  isPartial: boolean
}

/**
 * Decodes the first `byteLength` bytes of a response, given the response's
 * bytes as `chunks`. Returns null if the decode fails or its root doesn't
 * resolve before the next task. The caller can still use the full response.
 */
export async function decodeResponsePrefix<T>(
  chunks: Array<Uint8Array>,
  byteLength: number,
  headers: RequestHeaders | undefined
): Promise<T | null> {
  try {
    const buffer = new Uint8Array(byteLength)
    let size = 0
    for (const chunk of chunks) {
      if (size >= byteLength) {
        break
      }
      const part = chunk.subarray(0, byteLength - size)
      buffer.set(part, size)
      size += part.byteLength
    }
    const response = decodeBufferedResponse<T>(
      buffer.subarray(0, size),
      headers
    )

    return await new Promise<T | null>((resolve) => {
      const timeout = setTimeout(() => resolve(null), 0)
      const settle = (value: T | null) => {
        clearTimeout(timeout)
        resolve(value)
      }
      response.then(settle, () => settle(null))
    })
  } catch {
    return null
  }
}

/**
 * Decodes Flight bytes that are already buffered, either a whole response or
 * a prefix of one. We pass all the bytes to Flight as a single chunk so every
 * row is processed synchronously. That way, a value that resolves late in the
 * response (like vary params) can be read without awaiting, and a prefix
 * reads it as still pending.
 */
export function decodeBufferedResponse<T>(
  buffer: Uint8Array,
  headers: RequestHeaders | undefined
): Promise<T> {
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(buffer)
      controller.close()
    },
  })
  return createFromNextReadableStream<T>(stream, headers, {
    allowPartialStream: true,
  })
}

// Decodes a navigation response through a stream that's created synchronously,
// before the response arrives, and reads the response body once it does.
// React's timer starts when the decode starts, so DevTools can show the latency
// from the client to the server.
//
// When an HMR refresh can be superseded, it passes a signal, and the stream
// closes on abort. Closing the stream (rather than letting the aborted fetch
// error it) makes React's Flight client mark unresolved rows as halted: they
// suspend during render instead of rejecting, so a superseded request never
// surfaces an error on an already-committed tree. Because the stream is closed,
// there's also no unclosed-stream GC-root leak (see #89610).
function decodeNavigationResponse<T>(
  responsePromise: Promise<RSCResponse>,
  headers: RequestHeaders,
  signal: AbortSignal | undefined,
  responseChunks: Array<Uint8Array> | null
): Promise<T> & { _debugInfo?: Array<any> } {
  const canAbort = !!(
    process.env.__NEXT_DEV_SERVER &&
    process.env.__NEXT_SERVER_COMPONENTS_HMR_CANCELLATION &&
    signal !== undefined
  )
  let closed = false
  let reader: ReadableStreamDefaultReader<Uint8Array> | null = null
  let chunks: Array<Uint8Array> | null = null
  const stream = new ReadableStream<Uint8Array>({
    ...(canAbort
      ? {
          start(controller: ReadableStreamDefaultController<Uint8Array>) {
            const onAbort = () => {
              closed = true
              try {
                controller.close()
              } catch {}
              reader?.cancel().catch(() => {})
            }
            if (signal!.aborted) onAbort()
            else signal!.addEventListener('abort', onAbort, { once: true })
          },
        }
      : undefined),
    async pull(controller) {
      if (canAbort && closed) return
      if (reader === null) {
        let response: RSCResponse
        try {
          response = await responsePromise
        } catch (err) {
          if (!canAbort || !closed) controller.error(err)
          return
        }
        if (canAbort && closed) {
          response.body?.cancel().catch(() => {})
          return
        }
        const body = response.body
        if (body === null) {
          controller.close()
          return
        }
        reader = body.getReader()
        chunks = response.isPartial ? null : responseChunks
      }
      try {
        const { done, value } = await reader.read()
        if (canAbort && closed) return
        if (done) {
          controller.close()
        } else {
          chunks?.push(value)
          controller.enqueue(value)
        }
      } catch (err) {
        if (!canAbort || !closed) controller.error(err)
      }
    },
  })

  return createFromNextReadableStream<T>(stream, headers, {
    allowPartialStream: canAbort,
  }) as Promise<T> & { _debugInfo?: Array<any> }
}

/**
 * Strips the leading isPartial byte from an RSC response stream.
 *
 * The server prepends a single byte: '~' (0x7e) for partial, '#' (0x23) for
 * complete. These bytes cannot appear as the first byte of a valid RSC Flight
 * response (Flight rows start with a hex digit or ':').
 *
 * If the first byte is not a recognized marker, the stream is returned intact
 * and `isPartial` is determined by whether Cache Components is enabled.
 */
export async function stripIsPartialByte(
  stream: ReadableStream<Uint8Array>
): Promise<{ stream: ReadableStream<Uint8Array>; isPartial: boolean }> {
  // When there is no recognized marker byte, the fallback depends on whether
  // Cache Components is enabled. When enabled, dynamic navigation responses
  // don't have a marker but may contain dynamic holes, so they are treated as
  // partial. When disabled, unmarked responses are treated as non-partial.
  const defaultIsPartial = !!process.env.__NEXT_CACHE_COMPONENTS

  const reader = stream.getReader()
  const { done, value } = await reader.read()

  if (done || !value || value.byteLength === 0) {
    return {
      stream: new ReadableStream({ start: (c) => c.close() }),
      isPartial: defaultIsPartial,
    }
  }

  const firstByte = value[0]
  const hasMarker = firstByte === 0x23 || firstByte === 0x7e
  const isPartial = hasMarker ? firstByte === 0x7e : defaultIsPartial

  const remainder = hasMarker
    ? value.byteLength > 1
      ? value.subarray(1)
      : null
    : value

  return {
    isPartial,
    stream: new ReadableStream<Uint8Array>({
      start(controller) {
        if (remainder) {
          controller.enqueue(remainder)
        }
      },
      async pull(controller) {
        const result = await reader.read()
        if (result.done) {
          controller.close()
        } else {
          controller.enqueue(result.value)
        }
      },
    }),
  }
}

export async function createFetch(
  url: URL,
  headers: RequestHeaders,
  fetchPriority: 'auto' | 'high' | 'low' | null,
  signal?: AbortSignal
): Promise<RSCResponse> {
  // TODO: In output: "export" mode, the headers do nothing. Omit them (and the
  // cache busting search param) from the request so they're
  // maximally cacheable.

  if (process.env.__NEXT_TEST_MODE && fetchPriority !== null) {
    headers['Next-Test-Fetch-Priority'] = fetchPriority
  }

  const deploymentId = getDeploymentId()
  if (deploymentId) {
    headers['x-deployment-id'] = deploymentId
  }

  if (process.env.__NEXT_DEV_SERVER) {
    if (self.__next_r) {
      headers[NEXT_HTML_REQUEST_ID_HEADER] = self.__next_r
    }

    // Create a new request ID for the server action request. The server uses
    // this to tag debug information sent via WebSocket to the client, which
    // then routes those chunks to the debug channel associated with this ID.
    headers[NEXT_REQUEST_ID_HEADER] = crypto
      .getRandomValues(new Uint32Array(1))[0]
      .toString(16)
  }

  const fetchOptions: RequestInit = {
    // Backwards compat for older browsers. `same-origin` is the default in modern browsers.
    credentials: 'same-origin',
    headers,
    priority: fetchPriority || undefined,
    signal,
  }
  let fetchUrl = new URL(url)
  let browserResponse!: Response
  let redirected = false
  for (
    let n = 0;
    n <= (process.env.__NEXT_CLIENT_VALIDATE_RSC_REQUEST_HEADERS ? 20 : 0);
    n++
  ) {
    await setCacheBustingSearchParam(fetchUrl, headers)
    browserResponse = await fetch(fetchUrl, fetchOptions)
    if (!browserResponse.redirected) break
    redirected = true
    if (!process.env.__NEXT_CLIENT_VALIDATE_RSC_REQUEST_HEADERS) break
    const nextUrl = new URL(browserResponse.url, fetchUrl)
    if (
      nextUrl.origin !== fetchUrl.origin ||
      nextUrl.searchParams.get(NEXT_RSC_UNION_QUERY) ===
        fetchUrl.searchParams.get(NEXT_RSC_UNION_QUERY)
    ) {
      break
    }
    browserResponse.body?.cancel().catch(() => {})
    fetchUrl = nextUrl
  }

  const responseUrl = new URL(browserResponse.url, fetchUrl)
  responseUrl.searchParams.delete(NEXT_RSC_UNION_QUERY)

  let body: ReadableStream<Uint8Array> | null = browserResponse.body
  let isPartial = false
  if (process.env.__NEXT_CACHE_COMPONENTS) {
    if (!body) {
      if (process.env.NODE_ENV !== 'production') {
        const { InvariantError } =
          require('../../../shared/lib/invariant-error') as typeof import('../../../shared/lib/invariant-error')
        throw new InvariantError(
          'Expected RSC navigation response to have a body'
        )
      }
      throw new Error('')
    }
    const stripped = await stripIsPartialByte(body)
    body = stripped.stream
    isPartial = stripped.isPartial
  }

  return {
    url: responseUrl.href,
    redirected,
    ok: browserResponse.ok,
    headers: browserResponse.headers,
    status: browserResponse.status,
    body,
    isPartial,
  }
}

export function createFromNextReadableStream<T>(
  flightStream: ReadableStream<Uint8Array>,
  requestHeaders: RequestHeaders | undefined,
  options?: { allowPartialStream?: boolean }
): Promise<T> {
  return createFromReadableStream(
    flightStream,
    process.env.__NEXT_DEV_SERVER
      ? {
          callServer,
          findSourceMapURL,
          debugChannel:
            createDebugChannel && createDebugChannel(requestHeaders),
          unstable_allowPartialStream: options?.allowPartialStream,
        }
      : ({
          callServer,
          unstable_allowPartialStream: options?.allowPartialStream,
        } as Parameters<typeof createFromReadableStream>[1])
  )
}
