import type { IncomingMessage, ServerResponse } from 'http'
import type { RequestHandler } from '../../next'
import type { NextUrlWithParsedQuery } from '../../request-meta'
import type { FetchEventResult } from '../../web/types'

import setupDebug from 'next/dist/compiled/debug'
import { isAbortError } from '../../pipe-readable'
import { addRequestMeta } from '../../request-meta'

const debug = setupDebug('next:router-server:resolve-routes')

export type ProxyResult = {
  status: number
  headers: Headers
  bodyStream?: ReadableStream
  rewriteLocaleWasInferred: boolean
}

// When the handler declines the request, BaseServer throws a plain Error
// with a result. Checking for BubbledError would miss it.
function hasProxyResult(error: unknown): error is {
  result: Pick<FetchEventResult, 'response' | 'rewriteLocaleWasInferred'>
} {
  return (
    typeof error === 'object' &&
    error !== null &&
    'result' in error &&
    typeof error.result === 'object' &&
    error.result !== null &&
    'response' in error.result
  )
}

/**
 * Run the app's Proxy. proxy-request.ts forwards requests to another server.
 * Match the request and set initURL, initProtocol, clonableBody and locale
 * before calling. Reset middlewareInvoke before invoking the page handler.
 *
 * This sets res.statusCode even when routing continues. Most results have
 * a bodyStream, including an empty one, so use the headers to decide whether
 * Proxy answered. No result means the handler wrote directly or the client left.
 */
export async function runProxy(
  req: IncomingMessage,
  res: ServerResponse,
  parsedUrl: NextUrlWithParsedQuery,
  dev: boolean,
  handler: RequestHandler
): Promise<ProxyResult | undefined> {
  addRequestMeta(req, 'invokePath', '')
  addRequestMeta(req, 'invokeOutput', '')
  addRequestMeta(req, 'invokeQuery', {})
  addRequestMeta(req, 'middlewareInvoke', true)
  if (dev) {
    addRequestMeta(
      req,
      'devRequestTimingMiddlewareStart',
      process.hrtime.bigint()
    )
  }
  debug('invoking middleware', req.url, req.headers)

  try {
    await handler(req, res, parsedUrl)
  } catch (error) {
    if (!hasProxyResult(error)) {
      if (isAbortError(error)) return
      throw error
    }
    const { response, rewriteLocaleWasInferred } = error.result
    res.statusCode = response.status
    if (res.closed || res.finished) return

    let bodyStream: ReadableStream | undefined = response.body ?? undefined
    if (!bodyStream && response.status) {
      bodyStream = new ReadableStream({
        start(controller) {
          controller.enqueue('')
          controller.close()
        },
      })
    }
    return {
      status: response.status,
      headers: response.headers,
      bodyStream,
      rewriteLocaleWasInferred: rewriteLocaleWasInferred === true,
    }
  } finally {
    if (dev) {
      addRequestMeta(
        req,
        'devRequestTimingMiddlewareEnd',
        process.hrtime.bigint()
      )
    }
  }
}
