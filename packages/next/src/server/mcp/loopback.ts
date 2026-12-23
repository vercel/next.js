// Kept free of MCP SDK imports so `start-server` can require it without
// pulling the SDK into the `next-server` trace.
import { isIPv4 } from 'net'

/**
 * Returns true only when the TCP peer address is a loopback address
 * (`127.0.0.0/8`, `::1`, or IPv4-mapped `::ffff:127.0.0.0/8`).
 */
export function isLoopbackAddress(remoteAddress: string | undefined): boolean {
  if (!remoteAddress) {
    return false
  }
  const normalized = remoteAddress.toLowerCase()
  if (normalized === '::1' || normalized === '0:0:0:0:0:0:0:1') {
    return true
  }
  if (isIPv4(normalized)) {
    return normalized.startsWith('127.')
  }
  if (normalized.startsWith('::ffff:')) {
    const mapped = normalized.slice('::ffff:'.length)
    return isIPv4(mapped) && mapped.startsWith('127.')
  }
  return false
}

/**
 * Returns true only when the HTTP `Host` header names a loopback host
 * (`localhost`, `*.localhost`, `127.0.0.0/8`, or `[::1]`), blocking local
 * browser DNS-rebinding attacks against `/_next/mcp`.
 */
export function isLoopbackHostHeader(host: string | undefined): boolean {
  if (!host || /[\s@/?#]/.test(host)) {
    return false
  }
  let parsed: URL
  try {
    parsed = new URL(`http://${host}`)
  } catch {
    return false
  }
  const hostname = parsed.hostname.toLowerCase()
  if (hostname === 'localhost' || hostname.endsWith('.localhost')) {
    return true
  }
  if (hostname === '[::1]') {
    return true
  }
  return isIPv4(hostname) && hostname.startsWith('127.')
}
