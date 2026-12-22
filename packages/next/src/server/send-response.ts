import type { ServerResponse } from 'node:http'
import type { BaseNextRequest, BaseNextResponse } from './base-http'
import { isNodeNextResponse } from './base-http/helpers'

import { streamToNodeResponse } from './pipe-readable'
import { NEXT_RESPONSE_BUFFERED_BODY, splitCookiesString } from './web/utils'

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
 * Sends the response on the underlying next response object.
 *
 * @param req the underlying request object
 * @param res the underlying response object
 * @param response the response to send
 */
export async function sendResponse(
  req: BaseNextRequest,
  res: BaseNextResponse,
  response: Response & { [NEXT_RESPONSE_BUFFERED_BODY]?: Response['body'] },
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

    const { originalResponse } = res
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

    // Only look ahead on the original finite Fetch stream. A clone, a custom
    // body getter or an arbitrary ReadableStream must be able to stream immediately.
    await streamToNodeResponse(
      body,
      originalResponse,
      waitUntil,
      body === response[NEXT_RESPONSE_BUFFERED_BODY] &&
        !waitUntil &&
        !NON_ASCII.test(statusText) &&
        !hasNonAsciiHeaders(originalResponse)
    )
  }
}
