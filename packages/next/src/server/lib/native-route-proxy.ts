import {
  request,
  type Agent,
  type IncomingMessage,
  type ServerResponse,
} from 'http'
import { distinctHeaders, prepareNativeRequestHeaders } from './native-headers'

const NATIVE_ROUTE_ERROR_HEADER = 'x-next-internal-go-error'

// These fields use list syntax (Set-Cookie instead preserves separate field lines).
const MERGED_RESPONSE_HEADERS = new Set([
  'set-cookie',
  'link',
  'vary',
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
  route: string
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
  return new Promise<void>((resolve, reject) => {
    const upstream = request({
      hostname: '127.0.0.1',
      port: target.port,
      agent: target.agent,
      method: req.method,
      path: url,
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
      const diagnostic = response.headers[NATIVE_ROUTE_ERROR_HEADER]
      if (
        response.statusCode === 500 &&
        typeof diagnostic === 'string' &&
        diagnostic.startsWith(target.token + ':')
      ) {
        response.once('error', done)
        response.resume()
        const message = Buffer.from(
          diagnostic.slice(target.token.length + 1),
          'base64'
        ).toString('utf8')
        done(new Error(message))
        return
      }
      res.statusCode = response.statusCode || 502
      // Preserve repeated Set-Cookie and other response fields.
      const responseHeaders = distinctHeaders(response)
      for (const name in responseHeaders) {
        if (!Object.hasOwn(responseHeaders, name)) continue
        const value = responseHeaders[name]
        if (value === undefined) continue
        if (
          name === 'connection' ||
          name === 'transfer-encoding' ||
          name === NATIVE_ROUTE_ERROR_HEADER
        ) {
          continue
        }
        // Headers supplied by Next's routing/proxy phases remain on res.
        if (MERGED_RESPONSE_HEADERS.has(name)) {
          res.appendHeader(name, value)
        } else {
          res.setHeader(name, value.length === 1 ? value[0] : value)
        }
      }
      response.once('error', (error) => {
        if (finished) return
        if (res.headersSent) {
          console.error(
            `Go route response aborted after status ${res.statusCode} (${req.method} ${route})`,
            error
          )
          res.destroy()
          done()
        } else {
          res.destroy(error)
          done(error)
        }
      })
      res.once('finish', finish)
      response.pipe(res)
    })
    req.pipe(upstream)
  })
}
