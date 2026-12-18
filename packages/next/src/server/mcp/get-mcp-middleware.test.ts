import type { IncomingMessage, ServerResponse } from 'http'
import { EventEmitter } from 'events'
import type { NextConfigComplete } from '../config-shared'
import {
  generateMcpAuthToken,
  getMcpMiddleware,
  isValidMcpAuthHeader,
} from './get-mcp-middleware'

function createMockRequest(
  url: string,
  headers: Record<string, string | string[] | undefined> = {}
): IncomingMessage {
  const req = new EventEmitter() as IncomingMessage
  req.url = url
  req.method = 'POST'
  req.headers = headers
  return req
}

function createMockResponse() {
  const headers = new Map<string, string>()
  let body = ''
  const res = new EventEmitter() as ServerResponse & {
    _body: () => string
    _headers: Map<string, string>
  }
  res.statusCode = 200
  res.headersSent = false
  res.setHeader = ((
    name: string,
    value: string | number | readonly string[]
  ) => {
    headers.set(name.toLowerCase(), String(value))
    return res
  }) as ServerResponse['setHeader']
  res.end = ((chunk?: unknown) => {
    if (chunk !== undefined) {
      body += String(chunk)
    }
    res.headersSent = true
    res.emit('close')
    return res
  }) as ServerResponse['end']
  res._body = () => body
  res._headers = headers
  return res
}

describe('MCP dev server bearer auth', () => {
  it('generates distinct random URL-safe bearer tokens', () => {
    const tokenA = generateMcpAuthToken()
    const tokenB = generateMcpAuthToken()

    expect(tokenA).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(tokenB).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(tokenA).not.toBe(tokenB)
  })

  it('validates Authorization: Bearer headers strictly', () => {
    const token = generateMcpAuthToken()

    expect(isValidMcpAuthHeader(`Bearer ${token}`, token)).toBe(true)
    expect(isValidMcpAuthHeader(`bearer ${token}`, token)).toBe(true)
    expect(isValidMcpAuthHeader(undefined, token)).toBe(false)
    expect(isValidMcpAuthHeader('', token)).toBe(false)
    expect(isValidMcpAuthHeader(token, token)).toBe(false)
    expect(isValidMcpAuthHeader(`Basic ${token}`, token)).toBe(false)
    expect(isValidMcpAuthHeader(`Bearer ${token} extra`, token)).toBe(false)
    expect(isValidMcpAuthHeader(`Bearer ${token.slice(0, -1)}`, token)).toBe(
      false
    )
    expect(isValidMcpAuthHeader([`Bearer ${token}`], token)).toBe(false)
  })

  it('passes through non-MCP paths without checking auth', async () => {
    const middleware = getMcpMiddleware({
      projectPath: '/tmp/project',
      distDir: '/tmp/project/.next',
      nextConfig: {} as NextConfigComplete,
      pagesDir: undefined,
      appDir: undefined,
      sendHmrMessage: jest.fn(),
      getActiveConnectionCount: () => 0,
      getCompilationErrors: async () => [],
      getDevServerUrl: () => 'http://localhost:3000',
      authToken: generateMcpAuthToken(),
    })

    const next = jest.fn()
    const res = createMockResponse()
    await middleware(createMockRequest('/api/hello'), res, next)

    expect(next).toHaveBeenCalledTimes(1)
    expect(res.headersSent).toBe(false)
  })

  it.each([
    ['missing header', {}],
    ['wrong token', { authorization: 'Bearer wrong-token' }],
    ['wrong scheme', { authorization: 'Basic abc123' }],
  ])('rejects /_next/mcp requests with %s (401)', async (_label, headers) => {
    const middleware = getMcpMiddleware({
      projectPath: '/tmp/project',
      distDir: '/tmp/project/.next',
      nextConfig: {} as NextConfigComplete,
      pagesDir: undefined,
      appDir: undefined,
      sendHmrMessage: jest.fn(),
      getActiveConnectionCount: () => 0,
      getCompilationErrors: async () => [],
      getDevServerUrl: () => 'http://localhost:3000',
      authToken: generateMcpAuthToken(),
    })

    const next = jest.fn()
    const res = createMockResponse()
    await middleware(createMockRequest('/_next/mcp', headers), res, next)

    expect(next).not.toHaveBeenCalled()
    expect(res.statusCode).toBe(401)
    expect(res._headers.get('www-authenticate')).toBe(
      'Bearer realm="Next.js Dev MCP"'
    )
    expect(JSON.parse(res._body())).toMatchObject({
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message: expect.stringContaining('Authorization: Bearer'),
      },
      id: null,
    })
  })
})
