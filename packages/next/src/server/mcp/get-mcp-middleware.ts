import { randomBytes, timingSafeEqual } from 'crypto'
import type { ServerResponse, IncomingMessage } from 'http'
import {
  getOrCreateMcpServer,
  type McpServerOptions,
} from './get-or-create-mcp-server'
import { parseBody } from '../api-utils/node/parse-body'
import { parsePath } from '../../shared/lib/router/utils/parse-path'
import { removeTrailingSlash } from '../../shared/lib/router/utils/remove-trailing-slash'
import { StreamableHTTPServerTransport } from 'next/dist/compiled/@modelcontextprotocol/sdk/server/streamableHttp'

export interface McpMiddlewareOptions extends McpServerOptions {
  /**
   * Ephemeral bearer token generated when `next dev` starts. Every request to
   * `/_next/mcp` must present `Authorization: Bearer <token>`.
   */
  authToken: string
}

export function generateMcpAuthToken(): string {
  return randomBytes(32).toString('base64url')
}

export function isValidMcpAuthHeader(
  header: string | string[] | undefined,
  expectedToken: string
): boolean {
  if (typeof header !== 'string') {
    return false
  }
  const match = header.match(/^Bearer\s+(\S+)$/i)
  if (!match) {
    return false
  }
  const presented = Buffer.from(match[1], 'utf8')
  const expected = Buffer.from(expectedToken, 'utf8')
  return (
    presented.length === expected.length && timingSafeEqual(presented, expected)
  )
}

export function getMcpMiddleware(options: McpMiddlewareOptions) {
  return async function (
    req: IncomingMessage,
    res: ServerResponse,
    next: () => void
  ): Promise<void> {
    const { pathname } = parsePath(req.url || '')
    if (removeTrailingSlash(pathname) !== '/_next/mcp') {
      return next()
    }
    if (!isValidMcpAuthHeader(req.headers.authorization, options.authToken)) {
      res.statusCode = 401
      res.setHeader('WWW-Authenticate', 'Bearer realm="Next.js Dev MCP"')
      res.setHeader('Content-Type', 'application/json; charset=utf-8')
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          error: {
            code: -32000,
            message:
              'Unauthorized: pass the Authorization: Bearer <token> header printed by `next dev`.',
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
