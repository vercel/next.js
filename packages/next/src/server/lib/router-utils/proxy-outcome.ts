import type { IncomingHttpHeaders } from 'http'
import type { ProxyResult } from './run-proxy'
import setupDebug from 'next/dist/compiled/debug'
import { allowedStatusCodes } from '../../../lib/redirect-status'
import { toNodeOutgoingHttpHeaders } from '../../web/utils'
import { filterReqHeaders, ipcForbiddenHeaders } from '../server-ipc/utils'

const debug = setupDebug('next:router-server:resolve-routes')

type ProxyAction =
  | { type: 'continue' }
  | { type: 'redirect'; location: string; statusCode: number }
  | { type: 'response'; bodyStream?: ReadableStream; statusCode: number }

/**
 * Interpret the response without changing the request or consuming its body.
 * Apply remove before request. A response header can restore a removed name.
 * An undefined request value clears the field and would be lost in JSON.
 * Resolve rewrite.destination and action.location against the initial URL,
 * replacing x-middleware-rewrite and Location in the outgoing headers.
 * A rewrite to another origin ends routing before action is applied.
 */
export function getProxyOutcome(
  result: ProxyResult,
  current: Readonly<IncomingHttpHeaders>
) {
  const raw = toNodeOutgoingHttpHeaders(result.headers)
  debug('middleware res', result.status, raw)
  const headers = filterReqHeaders(raw, ipcForbiddenHeaders)
  const remove = new Set<string>()
  const request: Record<string, string | string[] | undefined> =
    Object.create(null)
  const response: Record<string, string | string[]> = {}

  // An override lists all the request fields to keep. A field removed
  // here can be added back by the response headers below.
  const override = headers['x-middleware-override-headers']
  if (override) {
    const names = typeof override === 'string' ? override.split(',') : override
    const keep = new Set(names.map((name) => name.trim()))
    delete headers['x-middleware-override-headers']

    for (const key of Object.keys(current)) {
      if (!keep.has(key)) remove.add(key)
    }
    for (const key of keep) {
      const valueKey = 'x-middleware-request-' + key
      const value = headers[valueKey]
      if (value !== current[key]) {
        request[key] = value
      }
      delete headers[valueKey]
    }
  }

  const next = headers['x-middleware-next']
  const destination = headers['x-middleware-rewrite']
  const location = headers.location
  delete headers['x-middleware-next']
  for (const [key, value] of Object.entries(headers)) {
    switch (key) {
      case 'content-length':
      case 'x-middleware-rewrite':
      case 'x-middleware-redirect':
      case 'x-middleware-refresh':
        break
      case 'x-middleware-set-cookie':
        // Only the downstream request needs this internal cookie header.
        request[key] = value
        break
      default:
        if (value) {
          request[key] = value
          response[key] = value
        }
    }
  }

  const rewrite =
    typeof destination === 'string' && destination
      ? { destination, localeWasInferred: result.rewriteLocaleWasInferred }
      : undefined
  let action: ProxyAction
  if (
    typeof location === 'string' &&
    location &&
    allowedStatusCodes.has(result.status)
  ) {
    action = { type: 'redirect', location, statusCode: result.status }
  } else if (
    location ||
    headers['x-middleware-refresh'] ||
    (!rewrite && !next)
  ) {
    // A 201 can have both a Location and a response body.
    action = {
      type: 'response',
      bodyStream: result.bodyStream,
      statusCode: result.status,
    }
  } else {
    action = { type: 'continue' }
  }

  return { remove, request, response, rewrite, action }
}
