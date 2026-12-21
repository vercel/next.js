import type { BaseNextRequest, BaseNextResponse } from './base-http'
import { isNodeNextResponse } from './base-http/helpers'

import { NextNodeServerSpan } from './lib/trace/constants'
import { getTracer } from './lib/trace/tracer'
import { streamToNodeResponse } from './pipe-readable'
import { splitCookiesString } from './web/utils'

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

const RESPONSE_RAW_BODY = Symbol.for('next.response.rawBody')

const noop = () => {}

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
  response: Response,
  waitUntil?: Promise<unknown>
): Promise<void> {
  if (
    // The type check here ensures that `req` is correctly typed, and the
    // environment variable check provides dead code elimination.
    process.env.NEXT_RUNTIME !== 'edge' &&
    isNodeNextResponse(res)
  ) {
    // Copy over the response status.
    res.statusCode = response.status
    res.statusMessage = response.statusText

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

    /**
     * The response can't be directly piped to the underlying response. The
     * following is duplicated from the edge runtime handler.
     *
     * See packages/next/server/next-server.ts
     */

    const { originalResponse } = res

    // Fast path for unconsumed buffered string bodies (e.g. NextResponse.json /
    // new NextResponse(str)): flush headers + body in a single `res.end(body)`
    // without materializing a ReadableStream.
    const rawBody = (response as Response & { [RESPONSE_RAW_BODY]?: string })[
      RESPONSE_RAW_BODY
    ]
    if (rawBody !== undefined && !response.bodyUsed) {
      if (req.method === 'HEAD') {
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
      if (rawBody.length > 0) {
        getTracer().trace(
          NextNodeServerSpan.startResponse,
          { spanName: 'start response' },
          () => undefined
        )
      }
      if (waitUntil) {
        // Write the buffered body before awaiting waitUntil so headers and
        // body commit immediately, and a rejecting waitUntil leaves the
        // response intact for callers to end cleanly.
        if (rawBody.length > 0) {
          originalResponse.write(rawBody)
          // Flush partial compressed output when compression middleware wraps res.
          if (
            'flush' in originalResponse &&
            typeof originalResponse.flush === 'function'
          ) {
            originalResponse.flush()
          }
        } else {
          originalResponse.flushHeaders()
        }
        if (
          originalResponse.errored ||
          originalResponse.destroyed ||
          originalResponse.writableFinished
        ) {
          return
        }
        await waitUntil
        if (
          originalResponse.errored ||
          originalResponse.destroyed ||
          originalResponse.writableFinished
        ) {
          return
        }
      }
      let settled = false
      let cleanup = noop
      const finished = new Promise<void>((resolve) => {
        const onDone = () => {
          if (settled) return
          settled = true
          originalResponse.off('finish', onDone)
          originalResponse.off('close', onDone)
          resolve()
        }
        cleanup = onDone
        originalResponse.once('finish', onDone)
        originalResponse.once('close', onDone)
      })
      if (waitUntil) {
        originalResponse.end()
      } else {
        originalResponse.end(rawBody)
      }
      if (!originalResponse.writableFinished && !originalResponse.destroyed) {
        await finished
      } else {
        cleanup()
      }
      return
    }

    // A response body must not be sent for HEAD requests. See https://httpwg.org/specs/rfc9110.html#HEAD
    if (response.body && req.method !== 'HEAD') {
      await streamToNodeResponse(response.body, originalResponse, waitUntil)
    } else {
      if (response.body) {
        // Cancel the unconsumed body without delaying or failing the HEAD response.
        try {
          response.body.cancel().catch(noop)
        } catch {}
      }
      originalResponse.end()
    }
  }
}
