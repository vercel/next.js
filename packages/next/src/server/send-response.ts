import type { ServerResponse } from 'node:http'
import type { BaseNextRequest, BaseNextResponse } from './base-http'
import { isNodeNextResponse } from './base-http/helpers'

import { NextNodeServerSpan } from './lib/trace/constants'
import { getTracer } from './lib/trace/tracer'
import { isAbortError, streamToNodeResponse } from './pipe-readable'
import {
  NEXT_RESPONSE_BUFFERED_BODY,
  NEXT_RESPONSE_FAST_SEND,
  splitCookiesString,
} from './web/utils'
import type { FastSendPayload } from './web/spec-extension/response'

// The body may have been transparently decoded (e.g. fetch decompresses a
// gzip body but preserves the original headers), in which case forwarding
// these headers produces invalid response framing. Matches FORBIDDEN_HEADERS
// in web/sandbox/sandbox.ts.
const FORBIDDEN_HEADERS = new Set([
  'content-length',
  'content-encoding',
  'transfer-encoding',
])

// TODO: this is not spec-compliant behavior and we should not restrict
// headers that are allowed to appear many times.
//
// See:
// https://github.com/vercel/next.js/pull/70127
const HEADERS_WITH_MULTIPLE_VALUES_ALLOWED = new Set([
  // can add more headers to this list if needed
  'set-cookie',
  'www-authenticate',
  'proxy-authenticate',
  'vary',
])

// Node encodes the status line and headers differently when coalescing them
// with binary data. Keep the existing flush behavior for non-ASCII ByteStrings.
const NON_ASCII = /[\x80-\xff]/

// Inspect the merged headers: middleware, next.config and custom servers can
// set values on the Node response that never appear in the Fetch headers.
function hasNonAsciiHeaders(res: ServerResponse): boolean {
  for (const name of res.getHeaderNames()) {
    const value = res.getHeader(name)
    if (typeof value === 'string') {
      if (NON_ASCII.test(value)) return true
    } else if (Array.isArray(value)) {
      for (const item of value) {
        if (NON_ASCII.test(item)) return true
      }
    }
  }
  return false
}

const noop = () => {}

const VALID_FAST_HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/
const NATIVE_SERVER_RESPONSE_SYMBOL = Symbol.for('@next/native-server-response')

type NativeServerResponseBaseline = {
  ServerResponse: typeof ServerResponse
  writeHead: ServerResponse['writeHead'] | null
  end: ServerResponse['end'] | null
  setHeader: ServerResponse['setHeader'] | null
  appendHeader: ServerResponse['appendHeader'] | null
  responseFinishChannel: { readonly hasSubscribers: boolean }
  requestStartChannel: { readonly hasSubscribers: boolean }
}

let nativeServerResponseBaseline: NativeServerResponseBaseline | undefined
if (process.env.NEXT_RUNTIME === 'edge') {
  nativeServerResponseBaseline = undefined
} else {
  const globalWithBaseline = globalThis as typeof globalThis & {
    [NATIVE_SERVER_RESPONSE_SYMBOL]?: NativeServerResponseBaseline
  }
  if (globalWithBaseline[NATIVE_SERVER_RESPONSE_SYMBOL] !== undefined) {
    nativeServerResponseBaseline =
      globalWithBaseline[NATIVE_SERVER_RESPONSE_SYMBOL]
  } else {
    const nodeHttp = require('node:http') as typeof import('node:http')
    const diagnosticsChannel =
      require('node:diagnostics_channel') as typeof import('node:diagnostics_channel')
    const proto = nodeHttp.ServerResponse.prototype
    const getProtoMethod = <K extends keyof ServerResponse>(
      key: K
    ): ServerResponse[K] | null => {
      for (
        let cur: object | null = proto;
        cur !== null;
        cur = Object.getPrototypeOf(cur)
      ) {
        const desc = Object.getOwnPropertyDescriptor(cur, key)
        if (desc) {
          return 'value' in desc && typeof desc.value === 'function'
            ? (desc.value as ServerResponse[K])
            : null
        }
      }
      return null
    }
    const verifyMethod = (
      fn: unknown,
      expectedName: string,
      expectedLength: number,
      headerPattern: RegExp,
      requiredTokens: readonly string[]
    ): boolean => {
      if (
        typeof fn !== 'function' ||
        fn.name !== expectedName ||
        fn.length !== expectedLength ||
        Reflect.ownKeys(fn).length > 3
      ) {
        return false
      }
      let src: string
      try {
        src = Function.prototype.toString.call(fn)
      } catch {
        return false
      }
      if (!headerPattern.test(src)) {
        return false
      }
      for (let i = 0; i < requiredTokens.length; i++) {
        if (!src.includes(requiredTokens[i])) {
          return false
        }
      }
      return true
    }
    const rawWriteHead = getProtoMethod('writeHead')
    const rawEnd = getProtoMethod('end')
    const rawSetHeader = getProtoMethod('setHeader')
    const rawAppendHeader = getProtoMethod('appendHeader')
    nativeServerResponseBaseline = {
      ServerResponse: nodeHttp.ServerResponse,
      writeHead: verifyMethod(
        rawWriteHead,
        'writeHead',
        3,
        /^function writeHead\(statusCode,\s*reason,\s*obj\)\s*\{/,
        ['this[kOutHeaders]', 'this._storeHeader(']
      )
        ? rawWriteHead
        : null,
      end: verifyMethod(
        rawEnd,
        'end',
        3,
        /^function end\(chunk,\s*encoding,\s*callback\)\s*\{/,
        ['this[kBytesWritten]', 'this[kCorked]', 'this._implicitHeader()']
      )
        ? rawEnd
        : null,
      setHeader: verifyMethod(
        rawSetHeader,
        'setHeader',
        2,
        /^function setHeader\(name,\s*value\)\s*\{/,
        ['kOutHeaders', 'ERR_HTTP_HEADERS_SENT']
      )
        ? rawSetHeader
        : null,
      appendHeader: verifyMethod(
        rawAppendHeader,
        'appendHeader',
        2,
        /^function appendHeader\(name,\s*value\)\s*\{/,
        ['kOutHeaders', 'ERR_HTTP_HEADERS_SENT']
      )
        ? rawAppendHeader
        : null,
      responseFinishChannel: diagnosticsChannel.channel(
        'http.server.response.finish'
      ),
      requestStartChannel: diagnosticsChannel.channel(
        'http.server.request.start'
      ),
    }
    globalWithBaseline[NATIVE_SERVER_RESPONSE_SYMBOL] =
      nativeServerResponseBaseline
  }
}

function isUninstrumentedNativeResponse(
  originalResponse: ServerResponse
): boolean {
  if (process.env.NEXT_RUNTIME === 'edge') {
    return false
  } else {
    const baseline = nativeServerResponseBaseline
    return (
      baseline !== undefined &&
      baseline.writeHead !== null &&
      originalResponse.writeHead === baseline.writeHead &&
      baseline.end !== null &&
      originalResponse.end === baseline.end &&
      baseline.setHeader !== null &&
      originalResponse.setHeader === baseline.setHeader &&
      baseline.appendHeader !== null &&
      originalResponse.appendHeader === baseline.appendHeader &&
      !baseline.responseFinishChannel.hasSubscribers &&
      !baseline.requestStartChannel.hasSubscribers &&
      originalResponse.listenerCount('finish') <= 1
    )
  }
}

function isValidFastHeaderValue(value: string): boolean {
  const len = value.length
  if (len > 0) {
    const first = value.charCodeAt(0)
    const last = value.charCodeAt(len - 1)
    if (
      first === 32 ||
      first === 9 ||
      first === 10 ||
      first === 13 ||
      last === 32 ||
      last === 9 ||
      last === 10 ||
      last === 13
    ) {
      return false
    }
  }
  for (let i = 0; i < len; i++) {
    const c = value.charCodeAt(i)
    if ((c < 32 && c !== 9) || c >= 127) return false
  }
  return true
}

/**
 * Builds a flat `[name, value, ...]` header array suitable for
 * `ServerResponse.writeHead(status, rawHeaders)` when both pre-existing Node
 * headers (or a deferred `defaultVaryHeader` from `NextNodeServer`) and
 * `headersInit` contain only simple ASCII headers with no `set-cookie`,
 * `trailer`, or framing conflicts. Returns `undefined` to fall back to the
 * general path.
 */
function tryBuildFastRawHeaders(
  headersInit: Record<string, string> | undefined,
  defaultContentType: string | undefined,
  contentLength: number | undefined,
  originalResponse?: ServerResponse,
  defaultVaryHeader?: string,
  checkNativeWriteHead = true
): string[] | undefined {
  const rawHeaders: string[] = []
  let existingValueIndex: Map<string, number> | undefined
  let varyValueIndex = -1
  let hasContentType = false

  if (originalResponse !== undefined) {
    const existingNames = originalResponse.getHeaderNames()
    // Instrumentation wrapping writeHead/end/setHeader/appendHeader, attaching
    // finish listeners, or subscribing to http.server diagnostics channels
    // reads outgoing headers from `getHeader()`/`getHeaders()`, which Node
    // leaves empty when `writeHead(status, rawHeaders)` is called directly.
    // Only take the raw-array fast path when the response is provably
    // uninstrumented (still allowing non-ServerResponse test mocks when no
    // preset/deferred headers are involved).
    if (
      checkNativeWriteHead &&
      !isUninstrumentedNativeResponse(originalResponse) &&
      (existingNames.length > 0 ||
        defaultVaryHeader !== undefined ||
        (nativeServerResponseBaseline !== undefined &&
          originalResponse instanceof
            nativeServerResponseBaseline.ServerResponse))
    ) {
      return undefined
    }
    if (existingNames.length > 0) {
      if (
        defaultVaryHeader !== undefined &&
        originalResponse.hasHeader('vary')
      ) {
        return undefined
      }
      for (let i = 0; i < existingNames.length; i++) {
        const lower = existingNames[i].toLowerCase()
        if (
          lower === 'set-cookie' ||
          lower === 'trailer' ||
          FORBIDDEN_HEADERS.has(lower)
        ) {
          return undefined
        }
        const val = originalResponse.getHeader(lower)
        let combined: string
        if (typeof val === 'string') {
          if (!isValidFastHeaderValue(val)) return undefined
          combined = val
        } else if (Array.isArray(val)) {
          if (
            val.length === 0 ||
            !HEADERS_WITH_MULTIPLE_VALUES_ALLOWED.has(lower)
          ) {
            return undefined
          }
          let joined = ''
          for (let j = 0; j < val.length; j++) {
            const item = String(val[j])
            if (item.length === 0 || !isValidFastHeaderValue(item)) {
              return undefined
            }
            joined = j === 0 ? item : `${joined}, ${item}`
          }
          combined = joined
        } else if (typeof val === 'number') {
          combined = String(val)
        } else {
          return undefined
        }
        if (headersInit !== undefined) {
          ;(existingValueIndex ??= new Map<string, number>()).set(
            lower,
            rawHeaders.length + 1
          )
        }
        rawHeaders.push(lower, combined)
        if (lower === 'content-type') {
          hasContentType = true
        }
      }
    }
  }

  if (defaultVaryHeader !== undefined) {
    varyValueIndex = rawHeaders.length + 1
    rawHeaders.push('vary', defaultVaryHeader)
  }

  if (headersInit !== undefined) {
    let firstLower: string | undefined
    let seen: Set<string> | undefined
    for (const name in headersInit) {
      const value = headersInit[name]
      if (
        !VALID_FAST_HEADER_NAME.test(name) ||
        !isValidFastHeaderValue(value)
      ) {
        return undefined
      }
      const lower = name.toLowerCase()
      if (
        lower === 'x-middleware-set-cookie' ||
        lower === 'set-cookie' ||
        lower === 'trailer' ||
        FORBIDDEN_HEADERS.has(lower)
      ) {
        return undefined
      }
      if (firstLower === undefined) {
        firstLower = lower
      } else if (seen === undefined) {
        if (lower === firstLower) return undefined
        seen = new Set([firstLower, lower])
      } else if (seen.has(lower)) {
        return undefined
      } else {
        seen.add(lower)
      }
      if (lower === 'vary' && varyValueIndex !== -1) {
        const prev = rawHeaders[varyValueIndex]
        if (prev.length === 0 || value.length === 0) {
          return undefined
        }
        if (prev !== value) {
          rawHeaders[varyValueIndex] = `${prev}, ${value}`
        }
        continue
      }
      if (existingValueIndex !== undefined) {
        const existingIdx = existingValueIndex.get(lower)
        if (existingIdx !== undefined) {
          if (!HEADERS_WITH_MULTIPLE_VALUES_ALLOWED.has(lower)) {
            continue
          }
          // Combine multi-value headers (e.g. `vary`) into a single entry so
          // Node 20's `writeHead(status, rawHeaders)` does not overwrite
          // earlier values when keys repeat in the flat array.
          const prev = rawHeaders[existingIdx]
          if (prev.length === 0 || value.length === 0) {
            return undefined
          }
          if (prev !== value) {
            rawHeaders[existingIdx] = `${prev}, ${value}`
          }
          continue
        }
      }
      if (lower === 'content-type') {
        hasContentType = true
      }
      rawHeaders.push(lower, value)
    }
  }

  if (!hasContentType && defaultContentType) {
    rawHeaders.push('content-type', defaultContentType)
  }
  if (contentLength !== undefined) {
    rawHeaders.push('content-length', String(contentLength))
  }
  return rawHeaders
}

function applyResponseHeader(
  req: BaseNextRequest,
  res: BaseNextResponse,
  name: string,
  value: string
): boolean {
  const lowerName = name.toLowerCase()

  // `x-middleware-set-cookie` is an internal header not needed for the response
  if (lowerName === 'x-middleware-set-cookie') return false
  if (FORBIDDEN_HEADERS.has(lowerName)) return false

  // Node rejects Trailer on responses that cannot use chunked encoding.
  if (
    lowerName === 'trailer' &&
    (req.method === 'HEAD' || res.statusCode === 204 || res.statusCode === 304)
  ) {
    return false
  }

  if (lowerName === 'set-cookie') {
    for (const cookie of splitCookiesString(value)) {
      res.appendHeader(name, cookie)
    }
  } else if (
    HEADERS_WITH_MULTIPLE_VALUES_ALLOWED.has(lowerName) ||
    !res.hasHeader(name)
  ) {
    res.appendHeader(name, value)
  }
  return lowerName === 'content-type'
}

const FAST_HANDLED = Symbol('next.sendResponse.handled')

function awaitResponseFinish(
  originalResponse: ServerResponse,
  body?: string | Uint8Array | null
): typeof FAST_HANDLED | Promise<void> {
  if (body === undefined || body === null) {
    originalResponse.end()
  } else {
    originalResponse.end(body)
  }
  if (originalResponse.writableFinished || originalResponse.destroyed) {
    return FAST_HANDLED
  }
  return new Promise<void>((resolve) => {
    const finish = () => {
      originalResponse.off('finish', finish)
      originalResponse.off('close', finish)
      resolve()
    }
    originalResponse.on('finish', finish)
    originalResponse.on('close', finish)
  })
}

/**
 * Attempts the single-writeHead + end() buffered fast path for unmaterialized
 * `FastResponse` / `NextResponse` payloads (including when `originalResponse`
 * carries ASCII preset headers or a deferred `defaultVaryHeader`). Returns
 * `undefined` when falling back to the general path, `FAST_HANDLED` when
 * completed synchronously, or a Promise when awaiting response finish.
 */
function trySendFastBuffered(
  req: BaseNextRequest,
  originalResponse: ServerResponse,
  fast: FastSendPayload,
  waitUntil: Promise<unknown> | undefined,
  hasCompression: boolean,
  detached: boolean,
  guardTracingActive: boolean,
  defaultVaryHeader?: string
): typeof FAST_HANDLED | Promise<void> | undefined {
  if (
    fast.rawStream !== undefined ||
    fast.headers ||
    waitUntil ||
    hasCompression ||
    req.method === 'HEAD' ||
    NON_ASCII.test(fast.statusText)
  ) {
    return undefined
  }
  const rawBody = fast.rawBody
  const byteLen =
    rawBody === undefined || rawBody === null
      ? 0
      : typeof rawBody === 'string'
        ? Buffer.byteLength(rawBody)
        : rawBody.byteLength
  const rawHeaders = tryBuildFastRawHeaders(
    fast.headersInit,
    fast.defaultContentType,
    fast.status === 204 || fast.status === 304 || fast.status === 101
      ? undefined
      : byteLen,
    originalResponse,
    defaultVaryHeader
  )
  if (rawHeaders === undefined) {
    return undefined
  }
  if (
    originalResponse.errored ||
    originalResponse.destroyed ||
    originalResponse.writableFinished
  ) {
    return FAST_HANDLED
  }
  fast.markUsed()
  if (byteLen > 0) {
    const tracer = getTracer()
    if (!guardTracingActive || tracer.isTracingActive()) {
      tracer.trace(
        NextNodeServerSpan.startResponse,
        { spanName: 'start response' },
        () => undefined
      )
    }
  }
  try {
    if (fast.statusText) {
      originalResponse.writeHead(fast.status, fast.statusText, rawHeaders)
    } else {
      originalResponse.writeHead(fast.status, rawHeaders)
    }
  } catch (err) {
    if (defaultVaryHeader !== undefined && !originalResponse.headersSent) {
      originalResponse.appendHeader('vary', defaultVaryHeader)
    }
    throw err
  }
  if (detached) {
    if (rawBody === undefined || rawBody === null) {
      originalResponse.end()
    } else {
      originalResponse.end(rawBody)
    }
    return FAST_HANDLED
  }
  return awaitResponseFinish(originalResponse, rawBody)
}

/**
 * Synchronous-capable variant of `sendResponse` for hot paths (e.g. App Route
 * handlers) where buffered responses without `waitUntil` can complete without
 * allocating a Promise or waiting on `close`/`finish` listeners.
 */
export function sendResponseSyncOrAsync(
  req: BaseNextRequest,
  res: BaseNextResponse,
  response: Response & {
    [NEXT_RESPONSE_BUFFERED_BODY]?: Response['body']
    [NEXT_RESPONSE_FAST_SEND]?: () => FastSendPayload | undefined
  },
  waitUntil?: Promise<unknown>,
  detached = false,
  defaultVaryHeader?: string
): void | Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'edge' && isNodeNextResponse(res)) {
    const { originalResponse } = res
    let fast: FastSendPayload | undefined
    try {
      fast = response[NEXT_RESPONSE_FAST_SEND]?.()
    } catch (err) {
      if (defaultVaryHeader !== undefined && !originalResponse.headersSent) {
        res.appendHeader('vary', defaultVaryHeader)
      }
      throw err
    }
    if (fast !== undefined) {
      const hasCompression =
        'flush' in originalResponse &&
        typeof originalResponse.flush === 'function'

      const bufferedResult = trySendFastBuffered(
        req,
        originalResponse,
        fast,
        waitUntil,
        hasCompression,
        detached,
        true,
        defaultVaryHeader
      )
      if (bufferedResult === FAST_HANDLED) return
      if (bufferedResult !== undefined) return bufferedResult

      // Ultra-fast streaming path (new Response(readableStream, { headers }))
      if (
        fast.rawStream !== undefined &&
        !fast.headers &&
        !waitUntil &&
        !hasCompression &&
        req.method !== 'HEAD' &&
        !NON_ASCII.test(fast.statusText) &&
        originalResponse.getHeaderNames().length === 0
      ) {
        const rawHeaders = tryBuildFastRawHeaders(
          fast.headersInit,
          fast.defaultContentType,
          undefined,
          undefined,
          defaultVaryHeader,
          false
        )
        if (rawHeaders !== undefined) {
          if (
            originalResponse.errored ||
            originalResponse.destroyed ||
            originalResponse.writableFinished
          ) {
            return
          }
          fast.markUsed()
          // Set status and headers without calling writeHead() yet so
          // headersSent stays false if the stream errors before chunk 1 (letting
          // callers still send a 500) and empty streams get Content-Length: 0.
          // Node still coalesces headers with the first write() when uncompressed.
          originalResponse.statusCode = fast.status
          if (fast.statusText) {
            originalResponse.statusMessage = fast.statusText
          }
          try {
            for (let i = 0; i < rawHeaders.length; i += 2) {
              originalResponse.setHeader(rawHeaders[i], rawHeaders[i + 1])
            }
          } catch (err) {
            if (
              defaultVaryHeader !== undefined &&
              !originalResponse.headersSent &&
              !originalResponse.hasHeader('vary')
            ) {
              originalResponse.appendHeader('vary', defaultVaryHeader)
            }
            throw err
          }
          return streamToNodeResponse(
            fast.rawStream,
            originalResponse,
            undefined,
            false,
            req.method,
            detached,
            true,
            true
          )
        }
      }
    }
  }
  return sendResponse(req, res, response, waitUntil, defaultVaryHeader)
}

/**
 * Sends the response on the underlying next response object.
 *
 * @param req the underlying request object
 * @param res the underlying response object
 * @param response the response to send
 */
export async function sendResponse(
  req: BaseNextRequest,
  res: BaseNextResponse,
  response: Response & {
    [NEXT_RESPONSE_BUFFERED_BODY]?: Response['body']
    [NEXT_RESPONSE_FAST_SEND]?: () => FastSendPayload | undefined
  },
  waitUntil?: Promise<unknown>,
  defaultVaryHeader?: string
): Promise<void> {
  if (
    // The type check here ensures that `req` is correctly typed, and the
    // environment variable check provides dead code elimination.
    process.env.NEXT_RUNTIME !== 'edge' &&
    isNodeNextResponse(res)
  ) {
    const { originalResponse } = res
    let fast: FastSendPayload | undefined
    try {
      fast = response[NEXT_RESPONSE_FAST_SEND]?.()
    } catch (err) {
      if (defaultVaryHeader !== undefined && !originalResponse.headersSent) {
        res.appendHeader('vary', defaultVaryHeader)
      }
      throw err
    }

    // Zero-stream fast path for unmaterialized NextResponse / FastResponse:
    // avoids undici ReadableStream pull and Node writev by passing the body
    // directly to writeHead + end(), hitting Node's single writeUtf8String path.
    if (fast !== undefined) {
      const hasCompression =
        'flush' in originalResponse &&
        typeof originalResponse.flush === 'function'

      const bufferedResult = trySendFastBuffered(
        req,
        originalResponse,
        fast,
        waitUntil,
        hasCompression,
        false,
        false,
        defaultVaryHeader
      )
      if (bufferedResult === FAST_HANDLED) return
      if (bufferedResult !== undefined) {
        await bufferedResult
        return
      }

      // General fast path: still avoids undici Response materialization while
      // applying headers, compression, HEAD, non-ASCII safety, and waitUntil.
      if (defaultVaryHeader !== undefined) {
        res.appendHeader('vary', defaultVaryHeader)
      }
      res.statusCode = fast.status
      res.statusMessage = fast.statusText
      let hasContentType = false

      if (fast.headers) {
        fast.headers.forEach((value, name) => {
          if (applyResponseHeader(req, res, name, value)) hasContentType = true
        })
      } else if (fast.headersInit) {
        for (const name in fast.headersInit) {
          if (applyResponseHeader(req, res, name, fast.headersInit[name])) {
            hasContentType = true
          }
        }
      }
      // Only apply defaultContentType when headers were not materialized
      // (materialization already inserted defaultContentType, so absence means
      // the caller explicitly deleted it).
      if (
        !fast.headers &&
        !hasContentType &&
        fast.defaultContentType &&
        !res.hasHeader('content-type')
      ) {
        res.appendHeader('content-type', fast.defaultContentType)
      }

      if (fast.rawStream !== undefined) {
        fast.markUsed()
        if (req.method === 'HEAD') {
          try {
            fast.rawStream.cancel().catch(noop)
          } catch {}
          originalResponse.end()
          return
        }
        const canCoalesce =
          !NON_ASCII.test(fast.statusText) &&
          !hasNonAsciiHeaders(originalResponse)
        await streamToNodeResponse(
          fast.rawStream,
          originalResponse,
          waitUntil,
          false,
          req.method,
          false,
          canCoalesce,
          true
        )
        return
      }

      // Attach a rejection handler to waitUntil immediately before any early
      // return (matching streamToNodeResponse) so torn-down, HEAD, or
      // null-body responses never trigger an unhandledRejection if waitUntil
      // rejects.
      const observedWaitUntil = waitUntil?.then(
        () => undefined,
        (err) => ({ rejected: true as const, err })
      )

      if (req.method === 'HEAD') {
        fast.markUsed()
        originalResponse.end()
        return
      }
      if (
        originalResponse.errored ||
        originalResponse.destroyed ||
        originalResponse.writableFinished
      ) {
        return
      }

      const rawBody = fast.rawBody
      fast.markUsed()
      if (rawBody === undefined || rawBody === null) {
        originalResponse.end()
        return
      }
      const byteLen =
        typeof rawBody === 'string'
          ? Buffer.byteLength(rawBody)
          : rawBody.byteLength
      if (byteLen > 0) {
        getTracer().trace(
          NextNodeServerSpan.startResponse,
          { spanName: 'start response' },
          () => undefined
        )
      }
      if (observedWaitUntil) {
        const canCoalesce =
          !NON_ASCII.test(fast.statusText) &&
          !hasNonAsciiHeaders(originalResponse) &&
          !originalResponse.hasHeader('trailer')
        if (!canCoalesce) {
          originalResponse.flushHeaders()
        }
        if (byteLen > 0) {
          originalResponse.write(rawBody)
          if (hasCompression) {
            ;(
              originalResponse as ServerResponse & { flush: () => void }
            ).flush()
          }
        } else if (canCoalesce) {
          originalResponse.flushHeaders()
        }
        if (
          originalResponse.errored ||
          originalResponse.destroyed ||
          originalResponse.writableFinished
        ) {
          return
        }
        const disconnected = await new Promise<boolean>((resolve, reject) => {
          let settled = false
          const onClose = () => {
            if (settled) return
            settled = true
            resolve(true)
          }
          originalResponse.once('close', onClose)
          observedWaitUntil.then((outcome) => {
            if (settled) return
            settled = true
            originalResponse.off('close', onClose)
            if (outcome?.rejected) {
              if (isAbortError(outcome.err)) {
                resolve(false)
                return
              }
              reject(
                new Error('failed to pipe response', { cause: outcome.err })
              )
              return
            }
            resolve(false)
          })
          if (
            originalResponse.errored ||
            originalResponse.destroyed ||
            originalResponse.writableFinished
          ) {
            onClose()
          }
        })
        if (
          disconnected ||
          originalResponse.errored ||
          originalResponse.destroyed ||
          originalResponse.writableFinished
        ) {
          return
        }
        const finishResult = awaitResponseFinish(originalResponse)
        if (finishResult !== FAST_HANDLED) {
          await finishResult
        }
        return
      }

      const canCoalesce =
        !NON_ASCII.test(fast.statusText) &&
        !hasNonAsciiHeaders(originalResponse) &&
        !originalResponse.hasHeader('trailer')
      if (!canCoalesce) {
        originalResponse.flushHeaders()
      } else if (
        !originalResponse.hasHeader('content-length') &&
        !originalResponse.hasHeader('transfer-encoding')
      ) {
        originalResponse.setHeader('content-length', byteLen)
      }
      const finishResult = awaitResponseFinish(originalResponse, rawBody)
      if (finishResult !== FAST_HANDLED) {
        await finishResult
      }
      return
    }

    // Apply any deferred Vary header before reading userland Response getters
    // (such as a throwing `status` or `headers` getter) so pre-commit errors
    // keep the same Vary header on the fallback 500 response.
    if (defaultVaryHeader !== undefined) {
      res.appendHeader('vary', defaultVaryHeader)
    }

    // Copy over the response status.
    res.statusCode = response.status
    const statusText = response.statusText
    res.statusMessage = statusText

    // Copy over the response headers.
    response.headers?.forEach((value, name) => {
      applyResponseHeader(req, res, name, value)
    })

    const body = response.body
    if (!body || req.method === 'HEAD') {
      // Cancel the unconsumed body without delaying or failing the HEAD response.
      if (body) {
        try {
          body.cancel().catch(noop)
        } catch {}
      }
      originalResponse.end()
      return
    }

    const canCoalesce =
      !NON_ASCII.test(statusText) && !hasNonAsciiHeaders(originalResponse)
    // Only look ahead on the original finite Fetch stream. A clone, a custom
    // body getter or an arbitrary ReadableStream must be able to stream immediately.
    await streamToNodeResponse(
      body,
      originalResponse,
      waitUntil,
      body === response[NEXT_RESPONSE_BUFFERED_BODY] &&
        !waitUntil &&
        canCoalesce,
      req.method,
      false,
      canCoalesce
    )
  }
}
