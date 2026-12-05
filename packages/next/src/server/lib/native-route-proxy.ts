import {
  request,
  type Agent,
  type IncomingMessage,
  type ServerResponse,
} from 'http'
import { NEXT_QUERY_PARAM_PREFIX } from '../../lib/constants'
import type { Params } from '../request/params'
import { normalizeNextQueryParam } from '../web/utils'
import { distinctHeaders, prepareNativeRequestHeaders } from './native-headers'

// These fields use list syntax (Set-Cookie preserves separate field lines).
// A Go handler's Vary replaces the proxy's value, matching hosted routing.
const MERGED_RESPONSE_HEADERS = new Set([
  'set-cookie',
  'link',
  'warning',
  'www-authenticate',
  'proxy-authenticate',
  'server-timing',
  'cache-control',
])

/**
 * The header that names the route a production Go executable serves, as
 * Vercel's routing sets it for the Next.js server in minimal mode.
 */
export const NATIVE_ROUTE_HEADER = 'x-matched-path'
const NATIVE_ROUTE_PARAMS_HEADER = 'x-next-internal-go-route-params'

function appendRouteParams(url: string, params: Params | undefined): string {
  const queryIndex = url.indexOf('?')
  const pathname = queryIndex === -1 ? url : url.slice(0, queryIndex)
  const fields =
    queryIndex === -1
      ? []
      : url
          .slice(queryIndex + 1)
          .split('&')
          .filter((field) => {
            const name = field.split('=', 1)[0]
            try {
              return !normalizeNextQueryParam(
                decodeURIComponent(name.replace(/\+/g, ' '))
              )
            } catch {
              return true
            }
          })
  for (const [name, value] of Object.entries(params ?? {})) {
    if (value === undefined) continue
    const key = NEXT_QUERY_PARAM_PREFIX + encodeURIComponent(name)
    for (const segment of Array.isArray(value) ? value : [value]) {
      fields.push(`${key}=${encodeURIComponent(segment)}`)
    }
  }
  return fields.length ? `${pathname}?${fields.join('&')}` : pathname
}

/**
 * The x-matched-path value that selects a route ID: its UTF-8 bytes, not
 * percent-encoded, as the platform sends it and as the executable reads it. A
 * Node header value is written as one byte per character, so each byte is
 * given as one character.
 */
export function nativeRouteHeaderValue(route: string): string {
  return Buffer.from(route, 'utf8').toString('latin1')
}

/** Forwards an admitted request to an authenticated worker's HTTP listener. */
export function proxyNativeRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: string,
  target: { port: number; agent: Agent; token: string },
  route: string,
  params: Params | undefined
): Promise<void> {
  const { headers, hasBody } = prepareNativeRequestHeaders(
    req,
    NATIVE_ROUTE_HEADER
  )
  // Header overrides can remove Content-Length. Transfer-Encoding is hop-by-hop,
  // so regenerate framing for the admitted body instead of relying on Node's
  // method-specific defaults (DELETE and OPTIONS do not default to chunking).
  if (headers['content-length'] === undefined && hasBody) {
    headers['transfer-encoding'] = 'chunked'
  }
  headers['x-next-internal-go-token'] = target.token
  headers[NATIVE_ROUTE_HEADER] = nativeRouteHeaderValue(route)
  headers[NATIVE_ROUTE_PARAMS_HEADER] = '1'
  return new Promise<void>((resolve, reject) => {
    const upstream = request({
      hostname: '127.0.0.1',
      port: target.port,
      agent: target.agent,
      method: req.method,
      path: appendRouteParams(url, params),
      headers,
    })
    const cancel = () => {
      upstream.destroy()
      done()
    }
    const finish = () => done()
    let finished = false
    const done = (error?: Error) => {
      if (finished) return
      finished = true
      req.off('aborted', cancel)
      res.off('close', cancel)
      res.off('finish', finish)
      if (error) reject(error)
      else resolve()
    }
    req.once('aborted', cancel)
    res.once('close', cancel)
    upstream.once('error', done)
    upstream.once('response', (response) => {
      res.statusCode = response.statusCode || 502
      // Preserve repeated Set-Cookie and other response fields.
      const responseHeaders = distinctHeaders(response)
      for (const name in responseHeaders) {
        if (!Object.hasOwn(responseHeaders, name)) continue
        const value = responseHeaders[name]
        if (value === undefined) continue
        if (name === 'connection' || name === 'transfer-encoding') continue
        // Headers supplied by Next's routing/proxy phases remain on res.
        if (MERGED_RESPONSE_HEADERS.has(name)) {
          res.appendHeader(name, value)
        } else {
          res.setHeader(name, value.length === 1 ? value[0] : value)
        }
      }
      response.once('error', (error) => {
        res.destroy(error)
        done(error)
      })
      res.once('finish', finish)
      response.pipe(res)
    })
    req.pipe(upstream)
  })
}
