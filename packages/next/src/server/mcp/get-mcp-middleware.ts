import type { ServerResponse, IncomingMessage } from 'http'
import { isIPv4 } from 'net'
import {
  getOrCreateMcpServer,
  type McpServerOptions,
} from './get-or-create-mcp-server'
import { parseBody } from '../api-utils/node/parse-body'
import { parsePath } from '../../shared/lib/router/utils/parse-path'
import { removeTrailingSlash } from '../../shared/lib/router/utils/remove-trailing-slash'
import { StreamableHTTPServerTransport } from 'next/dist/compiled/@modelcontextprotocol/sdk/server/streamableHttp'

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

export function getMcpMiddleware(options: McpServerOptions) {
  return async function (
    req: IncomingMessage,
    res: ServerResponse,
    next: () => void
  ): Promise<void> {
    const { pathname } = parsePath(req.url || '')
    if (removeTrailingSlash(pathname) !== '/_next/mcp') {
      return next()
    }
    if (
      !isLoopbackAddress(req.socket?.remoteAddress) ||
      !isLoopbackHostHeader(req.headers.host)
    ) {
      res.statusCode = 403
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          error: {
            code: -32000,
            message:
              'Forbidden: the Next.js development MCP endpoint only accepts loopback requests.',
          },
          id: null,
        })
      )
      return
    }
    const mcpServer = getOrCreateMcpServer(options)
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    })
    try {
      res.on('close', () => {
        transport.close()
      })
      await mcpServer.connect(transport)
      const parsedBody = await parseBody(req, 1024 * 1024) // 1MB limit
      await transport.handleRequest(req, res, parsedBody)
    } catch (error) {
      if (!res.headersSent) {
        res.statusCode = 500
        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        res.end(
          JSON.stringify({
            jsonrpc: '2.0',
            error: { code: -32000, message: 'Internal server error' },
            id: null,
          })
        )
      }
    }
  }
}
