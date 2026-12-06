import {
  request,
  type Agent,
  type IncomingMessage,
  type ServerResponse,
} from 'http'
import {
  basename,
  isAbsolute,
  relative,
  resolve as resolvePath,
  sep,
} from 'path'
import { pathToFileURL } from 'url'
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

/**
 * The x-matched-path value that selects a route ID: its UTF-8 bytes, not
 * percent-encoded, as the platform sends it and as the executable reads it. A
 * Node header value is written as one byte per character, so each byte is
 * given as one character.
 */
export function nativeRouteHeaderValue(route: string): string {
  return Buffer.from(route, 'utf8').toString('latin1')
}

export interface NativeGoModule {
  root: string
  importPath: string
}

const NATIVE_ROUTE_ERROR_HEADER = 'x-next-internal-go-error'
const GO_OVERLAY_PATH = /(?:^|\/)turbopack-go-overlay-[^/]+\//
const GO_STACK_FRAME = /^(.+)\(.*\)\n\t(.+\.go):(\d+)(?: \+0x[\da-f]+)?$/gm

function getGoPanicError(
  diagnostic: string,
  goModule: NativeGoModule | undefined
): Error {
  const separator = diagnostic.indexOf(':')
  const message = Buffer.from(
    separator === -1 ? diagnostic : diagnostic.slice(0, separator),
    'base64'
  ).toString('utf8')
  const error = new Error(
    separator === -1 ? message.split('\n', 1)[0] : message
  )
  const frames: string[] = []
  if (goModule && separator !== -1) {
    const stack = Buffer.from(
      diagnostic.slice(separator + 1),
      'base64'
    ).toString('utf8')
    const modulePrefix = goModule.importPath + '/'
    for (const [, method, rawFile, line] of stack.matchAll(GO_STACK_FRAME)) {
      if (
        !method.startsWith(modulePrefix) &&
        !method.startsWith(goModule.importPath + '.')
      ) {
        continue
      }

      // Go can resolve a relative //line filename against its temporary overlay
      // directory. Other files in the module can carry a -trimpath import prefix.
      let file = rawFile.replaceAll('\\', '/')
      const overlay = GO_OVERLAY_PATH.exec(file)
      if (overlay) {
        file = file.slice(overlay.index + overlay[0].length)
      } else if (file.startsWith(modulePrefix)) {
        file = file.slice(modulePrefix.length)
      }
      if (basename(file).startsWith('zz_next_route_')) continue
      const source = resolvePath(goModule.root, file)
      const fromRoot = relative(goModule.root, source)
      if (
        fromRoot === '..' ||
        fromRoot.startsWith('..' + sep) ||
        isAbsolute(fromRoot)
      ) {
        continue
      }

      const packageName = method.lastIndexOf('/') + 1
      const displayName = method.slice(method.indexOf('.', packageName) + 1)
      frames.push(
        `    at ${displayName} (${pathToFileURL(source).href}:${line}:1)`
      )
    }
  }
  // Use the ordinary overlay stack renderer so the message and Go call sites
  // appear in their respective sections. There are no Node proxy frames.
  error.stack = [error.toString().replaceAll('\n', ' '), ...frames].join('\n')
  return error
}

/** Forwards an admitted request to an authenticated worker's HTTP listener. */
export function proxyNativeRequest(
  req: IncomingMessage,
  res: ServerResponse,
  url: string,
  target: { port: number; agent: Agent; token: string },
  route: string,
  goModule?: NativeGoModule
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
        done(
          getGoPanicError(diagnostic.slice(target.token.length + 1), goModule)
        )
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
