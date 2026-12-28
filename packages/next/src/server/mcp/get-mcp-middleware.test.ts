import type { IncomingMessage, ServerResponse } from 'http'
import { EventEmitter } from 'events'
import type { NextConfigComplete } from '../config-shared'
import {
  getMcpMiddleware,
  isLoopbackAddress,
  isLoopbackHostHeader,
} from './get-mcp-middleware'

function createMockRequest(
  url: string,
  options: {
    remoteAddress?: string
    host?: string
  } = {}
): IncomingMessage {
  const req = new EventEmitter() as IncomingMessage
  req.url = url
  req.method = 'POST'
  req.headers = options.host !== undefined ? { host: options.host } : {}
  Object.defineProperty(req, 'socket', {
    value: { remoteAddress: options.remoteAddress },
  })
  return req
}

function createMockResponse() {
  const headers = new Map<string, string>()
  let body = ''
  let headersSent = false
  const emitter = new EventEmitter()
  Object.defineProperty(emitter, 'headersSent', {
    get: () => headersSent,
  })
  const res = emitter as unknown as ServerResponse
  res.statusCode = 200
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
    headersSent = true
    res.emit('close')
    return res
  }) as ServerResponse['end']
  return {
    res,
    getBody: () => body,
    getHeaders: () => headers,
  }
}

function createMiddleware() {
  return getMcpMiddleware({
    projectPath: '/tmp/project',
    distDir: '/tmp/project/.next',
    nextConfig: {} as NextConfigComplete,
    pagesDir: undefined,
    appDir: undefined,
    sendHmrMessage: jest.fn(),
    getActiveConnectionCount: () => 0,
    getCompilationErrors: async () => [],
    getDevServerUrl: () => 'http://localhost:3000',
  })
}

describe('MCP dev server loopback restriction', () => {
  it('recognizes loopback peer addresses and rejects network peers', () => {
    expect(isLoopbackAddress('127.0.0.1')).toBe(true)
    expect(isLoopbackAddress('127.0.0.2')).toBe(true)
    expect(isLoopbackAddress('::1')).toBe(true)
    expect(isLoopbackAddress('0:0:0:0:0:0:0:1')).toBe(true)
    expect(isLoopbackAddress('::ffff:127.0.0.1')).toBe(true)
    expect(isLoopbackAddress('::FFFF:127.0.0.1')).toBe(true)

    expect(isLoopbackAddress(undefined)).toBe(false)
    expect(isLoopbackAddress('')).toBe(false)
    expect(isLoopbackAddress('0.0.0.0')).toBe(false)
    expect(isLoopbackAddress('::')).toBe(false)
    expect(isLoopbackAddress('192.168.1.10')).toBe(false)
    expect(isLoopbackAddress('169.254.0.2')).toBe(false)
    expect(isLoopbackAddress('::ffff:192.168.1.10')).toBe(false)
    expect(isLoopbackAddress('fe80::1')).toBe(false)
  })

  it('recognizes loopback Host headers and rejects non-loopback or malformed hosts', () => {
    expect(isLoopbackHostHeader('localhost')).toBe(true)
    expect(isLoopbackHostHeader('localhost:3000')).toBe(true)
    expect(isLoopbackHostHeader('app.localhost:3000')).toBe(true)
    expect(isLoopbackHostHeader('127.0.0.1:3000')).toBe(true)
    expect(isLoopbackHostHeader('[::1]:3000')).toBe(true)

    expect(isLoopbackHostHeader(undefined)).toBe(false)
    expect(isLoopbackHostHeader('')).toBe(false)
    expect(isLoopbackHostHeader('evil.example:3000')).toBe(false)
    expect(isLoopbackHostHeader('localhost.evil.example:3000')).toBe(false)
    expect(isLoopbackHostHeader('192.168.1.10:3000')).toBe(false)
    expect(isLoopbackHostHeader('localhost@evil.example:3000')).toBe(false)
    expect(isLoopbackHostHeader('localhost:3000/foo')).toBe(false)
  })

  it('passes through non-MCP paths from non-loopback peers', async () => {
    const middleware = createMiddleware()
    const next = jest.fn()
    const { res } = createMockResponse()

    await middleware(
      createMockRequest('/api/hello', {
        remoteAddress: '192.168.1.10',
        host: '192.168.1.5:3000',
      }),
      res,
      next
    )

    expect(next).toHaveBeenCalledTimes(1)
    expect(res.headersSent).toBe(false)
  })

  it.each([
    [
      'non-loopback peer with spoofed localhost Host',
      { remoteAddress: '192.168.1.10', host: 'localhost:3000' },
    ],
    [
      'IPv4-mapped non-loopback peer with spoofed localhost Host',
      { remoteAddress: '::ffff:192.168.1.10', host: 'localhost:3000' },
    ],
    [
      'loopback peer with DNS-rebound Host header',
      { remoteAddress: '127.0.0.1', host: 'evil.example:3000' },
    ],
    ['loopback peer with missing Host header', { remoteAddress: '127.0.0.1' }],
    ['missing remoteAddress', { host: 'localhost:3000' }],
  ])('rejects /_next/mcp requests for %s (403)', async (_label, reqOptions) => {
    const middleware = createMiddleware()
    const next = jest.fn()
    const { res, getBody } = createMockResponse()

    await middleware(createMockRequest('/_next/mcp', reqOptions), res, next)

    expect(next).not.toHaveBeenCalled()
    expect(res.statusCode).toBe(403)
    expect(JSON.parse(getBody())).toMatchObject({
      jsonrpc: '2.0',
      error: {
        code: -32000,
        message: expect.stringContaining('loopback'),
      },
      id: null,
    })
  })
})
