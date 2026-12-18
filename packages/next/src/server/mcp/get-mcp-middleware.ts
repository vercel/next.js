import type { ServerResponse, IncomingMessage } from 'http'
import {
  getOrCreateMcpServer,
  type McpServerOptions,
} from './get-or-create-mcp-server'
import { parseBody } from '../api-utils/node/parse-body'
import { parsePath } from '../../shared/lib/router/utils/parse-path'
import { removeTrailingSlash } from '../../shared/lib/router/utils/remove-trailing-slash'
import { StreamableHTTPServerTransport } from 'next/dist/compiled/@modelcontextprotocol/sdk/server/streamableHttp'
import { isLoopbackAddress, isLoopbackHostname } from '../lib/is-loopback'

function hasLoopbackHost(host: string | undefined): boolean {
  if (!host || /[\s/\\?#@]/.test(host)) return false
  try {
    return isLoopbackHostname(new URL(`http://${host}`).hostname)
  } catch {
    return false
  }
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

    // The socket identifies the peer. The Host check also protects local
    // browser requests against DNS rebinding.
    if (
      !isLoopbackAddress(req.socket.remoteAddress) ||
      !hasLoopbackHost(req.headers.host)
    ) {
      res.statusCode = 403
      res.end('The Next.js MCP endpoint only accepts loopback connections.')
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
