import {
  request,
  type Agent,
  type IncomingMessage,
  type ServerResponse,
} from 'http'
import { distinctHeaders, prepareNativeRequestHeaders } from './native-headers'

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

function distinctHeaders(message: IncomingMessage): Record<string, string[]> {
  // Node's headersDistinct getter throws for names inherited from Object.prototype.
  const headers: Record<string, string[]> = Object.create(null)
  for (let i = 0; i < message.rawHeaders.length; i += 2) {
    const name = message.rawHeaders[i].toLowerCase()
    ;(headers[name] ||= []).push(message.rawHeaders[i + 1])
  }
  return headers
}

/**
 * Encodes a route ID as the value of the header that selects it in a production
 * Go executable. Route IDs can contain characters that are invalid in header
 * values, such as non-ASCII folder names, and "%" in literal folder names. The
 * executable decodes the value exactly once, so every route ID has exactly one
 * spelling: the dynamic /x/[id] is sent as %2Fx%2F%5Bid%5D, and a literal
 * /x/%5Bid%5D folder as %2Fx%2F%255Bid%255D.
 */
export function encodeNativeRouteId(route: string): string {
  return encodeURIComponent(route)
}

/** Forwards an admitted request to an authenticated worker's HTTP listener. */
export function proxyNativeRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: string,
  target: { port: number; agent: Agent; token: string },
  route: string
): Promise<void> {
  const { headers, hasBody } = prepareNativeRequestHeaders(req)
  // Header overrides can remove Content-Length. Transfer-Encoding is hop-by-hop,
  // so regenerate framing for the admitted body instead of relying on Node's
  // method-specific defaults (DELETE and OPTIONS do not default to chunking).
  if (headers['content-length'] === undefined && hasBody) {
    headers['transfer-encoding'] = 'chunked'
  }
  headers['x-next-internal-go-token'] = target.token
  // A production executable serves every route.go and selects this route.
  headers['x-next-internal-go-route'] = encodeNativeRouteId(route)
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
