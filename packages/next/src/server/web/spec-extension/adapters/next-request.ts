import type { BaseNextRequest } from '../../../base-http'
import type { NodeNextRequest } from '../../../base-http/node'
import type { WebNextRequest } from '../../../base-http/web'
import type { IncomingMessage } from 'node:http'
import type { Writable } from 'node:stream'

import { getRequestMeta } from '../../../request-meta'
import { fromNodeOutgoingHttpHeaders } from '../../utils'
import { createLazyNodeNextRequest, NextRequest } from '../request'
import { isNodeNextRequest, isWebNextRequest } from '../../../base-http/helpers'

export const ResponseAbortedName = 'ResponseAborted'
export class ResponseAborted extends Error {
  public readonly name = ResponseAbortedName
}

/**
 * Creates an AbortController tied to the closing of a ServerResponse (or other
 * appropriate Writable).
 *
 * If the `close` event is fired before the `finish` event, then we'll send the
 * `abort` signal.
 */
export function createAbortController(
  response: Writable,
  onCloseListenerRegistered?: () => void
): AbortController {
  const controller = new AbortController()

  // If `finish` fires first, then `res.end()` has been called and the close is
  // just us finishing the stream on our side. If `close` fires first, then we
  // know the client disconnected before we finished.
  onCloseListenerRegistered?.()
  response.once('close', () => {
    if (response.writableFinished) return

    controller.abort(new ResponseAborted())
  })

  return controller
}

/**
 * Creates an AbortSignal tied to the closing of a ServerResponse (or other
 * appropriate Writable).
 *
 * This cannot be done with the request (IncomingMessage or Readable) because
 * the `abort` event will not fire if to data has been fully read (because that
 * will "close" the readable stream and nothing fires after that).
 */
export function signalFromNodeResponse(
  response: Writable,
  onCloseListenerRegistered?: () => void
): AbortSignal {
  const { errored, destroyed, closed, writableFinished } = response
  if (errored || destroyed || (closed && !writableFinished)) {
    return AbortSignal.abort(errored ?? new ResponseAborted())
  }

  const { signal } = createAbortController(response, onCloseListenerRegistered)
  return signal
}

function isSimpleRelativeRequestUrl(reqUrl: string): boolean {
  if (reqUrl.length === 0 || reqUrl.charCodeAt(0) !== 47 /* '/' */) {
    return false
  }
  if (reqUrl.length > 1 && reqUrl.charCodeAt(1) === 47 /* '//' */) {
    return false
  }
  for (let i = 1; i < reqUrl.length; i++) {
    const ch = reqUrl.charCodeAt(i)
    if (
      ch <= 32 ||
      ch >= 127 ||
      ch === 35 /* '#' */ ||
      ch === 92 /* '\\' */ ||
      (ch === 46 /* '.' */ && reqUrl.charCodeAt(i - 1) === 47) /* '/.' */
    ) {
      return false
    }
  }
  return true
}

let lastSimpleOrigin = ''
let lastSimpleOriginSlash = ''

function extractSimpleHttpOrigin(base: string): string | null {
  if (
    lastSimpleOriginSlash.length > 0 &&
    base.startsWith(lastSimpleOriginSlash)
  ) {
    return lastSimpleOrigin
  }
  let schemeLen: number
  let defaultPort: string
  if (base.startsWith('http://')) {
    schemeLen = 7
    defaultPort = ':80'
  } else if (base.startsWith('https://')) {
    schemeLen = 8
    defaultPort = ':443'
  } else {
    return null
  }
  let end = base.length
  for (let i = schemeLen; i < base.length; i++) {
    const ch = base.charCodeAt(i)
    if (ch === 47 /* '/' */) {
      end = i
      break
    }
    if (
      ch <= 32 ||
      ch >= 127 ||
      ch === 35 /* '#' */ ||
      ch === 63 /* '?' */ ||
      ch === 64 /* '@' */ ||
      ch === 92 /* '\\' */ ||
      (ch >= 65 && ch <= 90) /* 'A'-'Z' */
    ) {
      return null
    }
  }
  if (end === schemeLen) return null
  const origin = base.slice(0, end)
  if (origin.endsWith(defaultPort)) return null
  if (end < base.length) {
    lastSimpleOrigin = origin
    lastSimpleOriginSlash = `${origin}/`
  }
  return origin
}

export class NextRequestAdapter {
  public static fromBaseNextRequest(
    request: BaseNextRequest,
    signal: AbortSignal
  ): NextRequest {
    if (
      // The type check here ensures that `req` is correctly typed, and the
      // environment variable check provides dead code elimination.
      process.env.NEXT_RUNTIME === 'edge' &&
      isWebNextRequest(request)
    ) {
      return NextRequestAdapter.fromWebNextRequest(request)
    } else if (
      // The type check here ensures that `req` is correctly typed, and the
      // environment variable check provides dead code elimination.
      process.env.NEXT_RUNTIME !== 'edge' &&
      isNodeNextRequest(request)
    ) {
      return NextRequestAdapter.fromNodeNextRequest(request, signal)
    } else {
      throw new Error('Invariant: Unsupported NextRequest type')
    }
  }

  public static fromNodeNextRequestLazy(
    request: NodeNextRequest,
    response: Writable,
    onCloseListenerRegistered?: () => void
  ): NextRequest {
    const reqUrl = request.url
    let url: string
    if (reqUrl.startsWith('http')) {
      url = new URL(reqUrl).href
    } else {
      const base = getRequestMeta(request, 'initURL')
      if (!base || !base.startsWith('http')) {
        url = isSimpleRelativeRequestUrl(reqUrl)
          ? `http://n${reqUrl}`
          : new URL(reqUrl, 'http://n').href
      } else {
        const origin = isSimpleRelativeRequestUrl(reqUrl)
          ? extractSimpleHttpOrigin(base)
          : null
        url = origin
          ? base.length === origin.length + reqUrl.length &&
            base.endsWith(reqUrl)
            ? base
            : `${origin}${reqUrl}`
          : new URL(reqUrl, base).href
      }
    }

    const method = request.method
    const body =
      method !== 'GET' &&
      method !== 'HEAD' &&
      method.toUpperCase() !== 'GET' &&
      method.toUpperCase() !== 'HEAD' &&
      request.body
        ? (request.body as unknown as IncomingMessage | ReadableStream)
        : null

    return createLazyNodeNextRequest(
      request.originalRequest,
      body,
      url,
      () => signalFromNodeResponse(response, onCloseListenerRegistered),
      method
    )
  }

  public static fromNodeNextRequest(
    request: NodeNextRequest,
    signal: AbortSignal
  ): NextRequest {
    // HEAD and GET requests can not have a body.
    let body: BodyInit | null = null
    if (request.method !== 'GET' && request.method !== 'HEAD' && request.body) {
      // @ts-expect-error - this is handled by undici, when streams/web land use it instead
      body = request.body
    }

    let url: URL
    if (request.url.startsWith('http')) {
      url = new URL(request.url)
    } else {
      // Grab the full URL from the request metadata.
      const base = getRequestMeta(request, 'initURL')
      if (!base || !base.startsWith('http')) {
        // Because the URL construction relies on the fact that the URL provided
        // is absolute, we need to provide a base URL. We can't use the request
        // URL because it's relative, so we use a dummy URL instead.
        url = new URL(request.url, 'http://n')
      } else {
        url = new URL(request.url, base)
      }
    }

    return new NextRequest(url, {
      method: request.method,
      headers: fromNodeOutgoingHttpHeaders(request.headers),
      duplex: 'half',
      signal,
      // geo
      // ip
      // nextConfig

      // body can not be passed if request was aborted
      // or we get a Request body was disturbed error
      ...(signal.aborted
        ? {}
        : {
            body,
          }),
    })
  }

  public static fromWebNextRequest(request: WebNextRequest): NextRequest {
    // HEAD and GET requests can not have a body.
    let body: ReadableStream | null = null
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      body = request.body
    }

    return new NextRequest(request.url, {
      method: request.method,
      headers: fromNodeOutgoingHttpHeaders(request.headers),
      duplex: 'half',
      signal: request.request.signal,
      // geo
      // ip
      // nextConfig

      // body can not be passed if request was aborted
      // or we get a Request body was disturbed error
      ...(request.request.signal.aborted
        ? {}
        : {
            body,
          }),
    })
  }
}
