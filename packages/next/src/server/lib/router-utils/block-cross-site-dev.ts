import type { Duplex } from 'stream'
import type { IncomingMessage, ServerResponse } from 'node:http'
import { parseUrl } from '../../../lib/url'
import { warnOnce } from '../../../build/output/log'
import { isCsrfOriginAllowed } from '../../app-render/csrf-protection'
import { parsePath } from '../../../shared/lib/router/utils/parse-path'
import { formatHostname } from '../format-hostname'
import {
  ALLOWED_DEV_ORIGINS_BUNDLED_DOC,
  ALLOWED_DEV_ORIGINS_DOC_URL,
} from '../../../shared/lib/allowed-dev-origins-docs'

// Hosts that are always allowed to request dev resources, in addition to the
// hostname the server was started with and `allowedDevOrigins`.
//
// These match the hostname of the request's `Origin` (or `Referer`), i.e. the
// host of the page that made the request, not the host it connected to. A page
// on a loopback origin can only be served by something already running on this
// machine, and `localhost` has always been allowed on any port, so the loopback
// IPs `127.0.0.1` and `[::1]` (the bracketed form a URL hostname uses) carry
// the same trust as `localhost`. DNS rebinding is still blocked: a rebound page
// keeps the attacker's domain as its origin, not the IP it resolves to.
const DEFAULT_ALLOWED_DEV_ORIGINS = [
  '**.localhost',
  'localhost',
  '127.0.0.1',
  '[::1]',
]

function getBlockedResourcePath(req: IncomingMessage): string {
  return parseUrl(req.url ?? '')?.pathname ?? req.url ?? '/_next/*'
}

function formatBlockedCrossSiteMessage(
  source: string | undefined,
  resourcePath: string
): string {
  const lines = [
    `Blocked cross-origin request to Next.js dev resource ${resourcePath}${getBlockedSourceDescription(source)}.`,
    'Cross-origin access to Next.js dev resources is blocked by default for safety.',
  ]

  // `source` has 3 meanings here:
  // - `'null'`: browser explicitly sent `Origin: null` for an opaque/sandboxed origin
  // - hostname string: we parsed an allowlistable host from Origin/Referer
  // - `undefined` (and effectively empty string): the request did not include a usable host
  if (source === 'null') {
    lines.push(
      '',
      'This request came from a privacy-sensitive or opaque origin, so Next.js cannot determine which host to allow.',
      'If you need it to succeed, load the dev server from a normal origin and add that host to "allowedDevOrigins".'
    )
  } else if (source) {
    lines.push(
      '',
      'To allow this host in development, add it to "allowedDevOrigins" in next.config.js and restart the dev server:',
      '',
      '// next.config.js',
      'module.exports = {',
      `  allowedDevOrigins: ['${source}'],`,
      '}'
    )
  } else {
    lines.push(
      '',
      'This request did not include an allowlistable source host.',
      'If you need it to succeed, make sure the browser sends an Origin or Referer from a host listed in "allowedDevOrigins".'
    )
  }

  lines.push(
    '',
    `Read more: ${ALLOWED_DEV_ORIGINS_BUNDLED_DOC} (docs for your installed version)`,
    `or ${ALLOWED_DEV_ORIGINS_DOC_URL}`
  )
  return lines.join('\n')
}

function getBlockedSourceDescription(source: string | undefined): string {
  if (source === 'null') {
    return ' from a privacy-sensitive or opaque origin'
  }

  if (source) {
    return ` from "${source}"`
  }

  return ' from an unknown source'
}

function blockRequest(
  req: IncomingMessage,
  res: ServerResponse | Duplex,
  source: string | undefined
): boolean {
  warnOnce(formatBlockedCrossSiteMessage(source, getBlockedResourcePath(req)))

  if ('statusCode' in res) {
    res.statusCode = 403
    res.end('Unauthorized')
  } else {
    // A rejected WebSocket upgrade still needs an HTTP status line, otherwise
    // the browser reports an opaque invalid-response handshake error instead
    // of the 403.
    res.end(
      'HTTP/1.1 403 Forbidden\r\n' +
        'Connection: close\r\n' +
        'Content-Type: text/plain\r\n' +
        'Content-Length: 12\r\n' +
        '\r\n' +
        'Unauthorized'
    )
  }

  return true
}

function parseHostnameFromHeader(
  header: string | string[] | undefined
): string | undefined {
  const headerValue = Array.isArray(header) ? header[0] : header

  if (!headerValue || headerValue === 'null') {
    return
  }

  const parsedHeader = parseUrl(headerValue)
  return parsedHeader?.hostname.toLowerCase()
}

function isInternalEndpoint(req: IncomingMessage): boolean {
  if (!req.url) return false

  const { pathname } = parsePath(req.url)

  // TODO: We should standardize on a single prefix for this
  const isMiddlewareRequest = pathname.includes('/__nextjs')
  const isInternalAsset = pathname.includes('/_next')
  // Static media requests are excluded, as they might be loaded via CSS and would fail
  // CORS checks.
  const isIgnoredRequest =
    pathname.includes('/_next/image') ||
    pathname.includes('/_next/static/media') ||
    pathname.includes('/_next/static/immutable/media')

  return !isIgnoredRequest && (isInternalAsset || isMiddlewareRequest)
}

export function isRequestInsightsHmrAllowed(
  req: Pick<IncomingMessage, 'url' | 'headers'>,
  hmrPath: string,
  allowedDevOrigins: string[] | undefined,
  hostname: string | undefined
): boolean {
  if (req.url?.split('?', 1)[0] !== hmrPath) return false

  // Only send Request Insights to a positively identified browser origin.
  // Other HMR traffic continues to use the existing upgrade policy.
  const origin = req.headers.origin
  if (!origin || !URL.canParse(origin)) return false
  const parsed = new URL(origin)
  return (
    (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
    parsed.origin === origin &&
    isCsrfOriginAllowed(
      parsed.hostname,
      getRequestInsightsAllowedOrigins(allowedDevOrigins, hostname)
    )
  )
}

// Keep the Request Insights allowlist independent of general dev resources.
function getRequestInsightsAllowedOrigins(
  allowedDevOrigins: string[] | undefined,
  hostname: string | undefined
): string[] {
  return [
    '**.localhost',
    'localhost',
    ...(allowedDevOrigins ?? []),
    ...(hostname ? [hostname] : []),
  ]
}

export const blockCrossSiteDEV = (
  req: IncomingMessage,
  res: ServerResponse | Duplex,
  allowedDevOrigins: string[] | undefined,
  hostname: string | undefined
): boolean => {
  const allowedOrigins = [
    ...DEFAULT_ALLOWED_DEV_ORIGINS,
    ...(allowedDevOrigins ?? []),
  ]
  if (hostname) {
    // The `--hostname` option uses an unbracketed IPv6 address (`::1`), while
    // parsed Origin and Referer hostnames are bracketed (`[::1]`).
    allowedOrigins.push(formatHostname(hostname))
  }

  // only process internal URLs/middleware
  if (!isInternalEndpoint(req)) {
    return false
  }

  // block non-cors request from cross-site e.g. script tag on
  // different host
  if (
    req.headers['sec-fetch-mode'] === 'no-cors' &&
    req.headers['sec-fetch-site'] === 'cross-site'
  ) {
    // no-cors requests do not send an Origin header, so fall back to Referer
    // when validating configured cross-site script loads.
    const refererHostname = parseHostnameFromHeader(req.headers['referer'])

    if (
      refererHostname &&
      isCsrfOriginAllowed(refererHostname, allowedOrigins)
    ) {
      return false
    }

    return blockRequest(req, res, refererHostname)
  }

  // ensure websocket requests are only fulfilled from allowed origin
  const rawOrigin = req.headers['origin']
  const originHeader = Array.isArray(rawOrigin) ? rawOrigin[0] : rawOrigin
  const parsedOrigin =
    originHeader && originHeader !== 'null'
      ? parseUrl(originHeader)
      : originHeader

  const originLowerCase =
    parsedOrigin === undefined || typeof parsedOrigin === 'string'
      ? parsedOrigin
      : parsedOrigin.hostname.toLowerCase()

  // Allow requests with no origin since those are just GET requests from same-site
  return (
    originLowerCase !== undefined &&
    !isCsrfOriginAllowed(originLowerCase, allowedOrigins) &&
    blockRequest(req, res, originLowerCase)
  )
}
