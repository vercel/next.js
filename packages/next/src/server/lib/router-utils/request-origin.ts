import type { IncomingHttpHeaders, IncomingMessage } from 'http'
import type { TLSSocket } from 'tls'
import { formatHostname } from '../format-hostname'

export function getRequestOrigin(
  req: IncomingMessage,
  { hostname, port }: { hostname?: string; port: number },
  trustHostHeader: boolean | undefined
) {
  const initProtocol =
    (req.socket as TLSSocket)?.encrypted ||
    req.headers['x-forwarded-proto']?.includes('https')
      ? 'https'
      : 'http'
  const initURL = trustHostHeader
    ? `https://${req.headers.host || 'localhost'}${req.url}`
    : port
      ? `${initProtocol}://${formatHostname(hostname || 'localhost')}:${port}${req.url}`
      : req.url || ''
  return { initProtocol, initURL }
}

/** Matches NextNodeServer.attachRequestMeta after forwarded headers are set. */
export function getServerRequestOrigin(
  req: { headers: IncomingHttpHeaders; url?: string },
  { fetchHostname, port }: { fetchHostname?: string; port?: number },
  trustHostHeader: boolean | undefined
) {
  const initProtocol = req.headers['x-forwarded-proto']?.includes('https')
    ? 'https'
    : 'http'
  const initURL =
    fetchHostname && port
      ? `${initProtocol}://${fetchHostname}:${port}${req.url}`
      : trustHostHeader
        ? `https://${req.headers.host || 'localhost'}${req.url}`
        : req.url || ''
  return { initProtocol, initURL }
}

export function setForwardedHeaders(
  headers: IncomingHttpHeaders,
  originalRequest: IncomingMessage | null,
  hostname: string | undefined,
  port: number | undefined
) {
  const forwardedProtocol = originalRequest?.headers['x-forwarded-proto']
  const isHttps = forwardedProtocol
    ? forwardedProtocol === 'https'
    : !!(originalRequest?.socket as TLSSocket)?.encrypted
  headers['x-forwarded-host'] ??= headers.host ?? hostname
  headers['x-forwarded-port'] ??= port
    ? port.toString()
    : isHttps
      ? '443'
      : '80'
  headers['x-forwarded-proto'] ??= isHttps ? 'https' : 'http'
  headers['x-forwarded-for'] ??= originalRequest?.socket?.remoteAddress
}
