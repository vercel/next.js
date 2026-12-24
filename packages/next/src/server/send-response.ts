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

/**
 * Builds a flat `[name, value, ...]` header array suitable for
 * `ServerResponse.writeHead(status, rawHeaders)` when `headersInit` contains
 * only simple ASCII headers with no `set-cookie`, `trailer`, or duplicate
 * case-insensitive names. Returns `undefined` to fall back to the general path.
 */
const VALID_FAST_HEADER_NAME = /^[!#$%&'*+\-.^_`|~0-9A-Za-z]+$/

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

function tryBuildFastRawHeaders(
  headersInit: Record<string, string> | undefined,
  defaultContentType: string | undefined,
  contentLength: number | undefined
): string[] | undefined {
  let rawHeaders: string[]
  let hasContentType = false
  if (headersInit === undefined) {
    rawHeaders = []
  } else {
    rawHeaders = []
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
  detached = false
): void | Promise<void> {
  if (process.env.NEXT_RUNTIME !== 'edge' && isNodeNextResponse(res)) {
    const { originalResponse } = res
    const fast = response[NEXT_RESPONSE_FAST_SEND]?.()
    if (fast !== undefined) {
      const hasCompression =
        'flush' in originalResponse &&
        typeof originalResponse.flush === 'function'

      // Ultra-fast buffered path (NextResponse.json / Response.json / string / Uint8Array / null)
      if (
        fast.rawStream === undefined &&
        !fast.headers &&
        !waitUntil &&
        !hasCompression &&
        req.method !== 'HEAD' &&
        !NON_ASCII.test(fast.statusText) &&
        originalResponse.getHeaderNames().length === 0
      ) {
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
            : byteLen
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
          if (byteLen > 0) {
            const tracer = getTracer()
            if (tracer.isTracingActive()) {
              tracer.trace(
                NextNodeServerSpan.startResponse,
                { spanName: 'start response' },
                () => undefined
              )
            }
          }
          if (fast.statusText) {
            originalResponse.writeHead(fast.status, fast.statusText, rawHeaders)
          } else {
            originalResponse.writeHead(fast.status, rawHeaders)
          }
          if (detached) {
            if (rawBody === undefined || rawBody === null) {
              originalResponse.end()
            } else {
              originalResponse.end(rawBody)
            }
            return
          }
          return new Promise<void>((resolve) => {
            let done = false
            const finish = () => {
              if (done) return
              done = true
              originalResponse.off('close', finish)
              resolve()
            }
            originalResponse.once('close', finish)
            if (rawBody === undefined || rawBody === null) {
              originalResponse.end(finish)
            } else {
              originalResponse.end(rawBody, finish)
            }
            if (
              originalResponse.writableFinished ||
              originalResponse.destroyed
            ) {
              finish()
            }
          })
        }
      }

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
          undefined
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
          for (let i = 0; i < rawHeaders.length; i += 2) {
            originalResponse.setHeader(rawHeaders[i], rawHeaders[i + 1])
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
  return sendResponse(req, res, response, waitUntil)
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
  waitUntil?: Promise<unknown>
): Promise<void> {
  if (
    // The type check here ensures that `req` is correctly typed, and the
    // environment variable check provides dead code elimination.
    process.env.NEXT_RUNTIME !== 'edge' &&
    isNodeNextResponse(res)
  ) {
    const { originalResponse } = res
    const fast = response[NEXT_RESPONSE_FAST_SEND]?.()

    // Zero-stream fast path for unmaterialized NextResponse / FastResponse:
    // avoids undici ReadableStream pull and Node writev by passing the body
    // directly to writeHead + end(), hitting Node's single writeUtf8String path.
    if (fast !== undefined) {
      const hasCompression =
        'flush' in originalResponse &&
        typeof originalResponse.flush === 'function'

      // Ultra-fast buffered path: no mutated Headers, no pre-existing Node
      // headers, non-HEAD, no waitUntil, no compression wrapper, ASCII headers.
      if (
        fast.rawStream === undefined &&
        !fast.headers &&
        !waitUntil &&
        !hasCompression &&
        req.method !== 'HEAD' &&
        !NON_ASCII.test(fast.statusText) &&
        originalResponse.getHeaderNames().length === 0
      ) {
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
            : byteLen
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
          if (byteLen > 0) {
            getTracer().trace(
              NextNodeServerSpan.startResponse,
              { spanName: 'start response' },
              () => undefined
            )
          }
          if (fast.statusText) {
            originalResponse.writeHead(fast.status, fast.statusText, rawHeaders)
          } else {
            originalResponse.writeHead(fast.status, rawHeaders)
          }
          await new Promise<void>((resolve) => {
            let done = false
            const finish = () => {
              if (done) return
              done = true
              originalResponse.off('close', finish)
              resolve()
            }
            originalResponse.once('close', finish)
            if (rawBody === undefined || rawBody === null) {
              originalResponse.end(finish)
            } else {
              originalResponse.end(rawBody, finish)
            }
            if (
              originalResponse.writableFinished ||
              originalResponse.destroyed
            ) {
              finish()
            }
          })
          return
        }
      }

      // General fast path: still avoids undici Response materialization while
      // applying headers, compression, HEAD, non-ASCII safety, and waitUntil.
      res.statusCode = fast.status
      res.statusMessage = fast.statusText
      let hasContentType = false
      const applyHeader = (name: string, value: string) => {
        const lowerName = name.toLowerCase()
        if (lowerName === 'x-middleware-set-cookie') return
        if (FORBIDDEN_HEADERS.has(lowerName)) return
        if (
          lowerName === 'trailer' &&
          (req.method === 'HEAD' ||
            res.statusCode === 204 ||
            res.statusCode === 304)
        ) {
          return
        }
        if (lowerName === 'content-type') hasContentType = true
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
      }

      if (fast.headers) {
        fast.headers.forEach((value, name) => applyHeader(name, value))
      } else if (fast.headersInit) {
        for (const name in fast.headersInit) {
          applyHeader(name, fast.headersInit[name])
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
        // Race waitUntil against client disconnect (matching streamToNodeResponse)
        // so a disconnected response does not hang awaiting background work, and
        // swallow AbortError/ResponseAborted rejections consistently with
        // streamToNodeResponse.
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
        await new Promise<void>((resolve) => {
          let done = false
          const finish = () => {
            if (done) return
            done = true
            originalResponse.off('finish', finish)
            originalResponse.off('close', finish)
            resolve()
          }
          originalResponse.once('finish', finish)
          originalResponse.once('close', finish)
          originalResponse.end()
          if (originalResponse.writableFinished || originalResponse.destroyed) {
            finish()
          }
        })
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
      await new Promise<void>((resolve) => {
        let done = false
        const finish = () => {
          if (done) return
          done = true
          originalResponse.off('finish', finish)
          originalResponse.off('close', finish)
          resolve()
        }
        originalResponse.once('finish', finish)
        originalResponse.once('close', finish)
        originalResponse.end(rawBody)
        if (originalResponse.writableFinished || originalResponse.destroyed) {
          finish()
        }
      })
      return
    }

    // Copy over the response status.
    res.statusCode = response.status
    const statusText = response.statusText
    res.statusMessage = statusText

    // Copy over the response headers.
    response.headers?.forEach((value, name) => {
      const lowerName = name.toLowerCase()

      // `x-middleware-set-cookie` is an internal header not needed for the response
      if (lowerName === 'x-middleware-set-cookie') {
        return
      }

      if (FORBIDDEN_HEADERS.has(lowerName)) {
        return
      }

      // Node rejects Trailer on responses that cannot use chunked encoding.
      if (
        lowerName === 'trailer' &&
        (req.method === 'HEAD' ||
          res.statusCode === 204 ||
          res.statusCode === 304)
      ) {
        return
      }

      // The append handling is special cased for `set-cookie`.
      if (lowerName === 'set-cookie') {
        // TODO: (wyattjoh) replace with native response iteration when we can upgrade undici
        for (const cookie of splitCookiesString(value)) {
          res.appendHeader(name, cookie)
        }
      } else {
        // only append the header if it is either not present in the outbound response
        // or if the header supports multiple values
        if (
          HEADERS_WITH_MULTIPLE_VALUES_ALLOWED.has(lowerName) ||
          !res.hasHeader(name)
        ) {
          res.appendHeader(name, value)
        }
      }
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
