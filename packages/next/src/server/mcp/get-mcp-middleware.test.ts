import { IncomingMessage, ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { isLoopbackAddress } from '../lib/is-loopback'
import { getMcpMiddleware } from './get-mcp-middleware'

jest.mock('./get-or-create-mcp-server', () => ({
  getOrCreateMcpServer: jest.fn(),
}))

describe('MCP loopback access', () => {
  it.each(['127.0.0.1', '127.3.2.1', '::1', '::ffff:127.0.0.1'])(
    'recognizes %s as a loopback peer',
    (address) => {
      expect(isLoopbackAddress(address)).toBe(true)
    }
  )

  it.each([
    { remoteAddress: '192.0.2.1', host: 'localhost:3000' },
    { remoteAddress: '2001:db8::1', host: 'localhost:3000' },
    { remoteAddress: undefined, host: 'localhost:3000' },
    { remoteAddress: '127.0.0.1', host: 'example.test:3000' },
    { remoteAddress: '::1', host: undefined },
  ])(
    'rejects peer $remoteAddress with host $host',
    async ({ remoteAddress, host }) => {
      const socket = new Socket()
      Object.defineProperty(socket, 'remoteAddress', { value: remoteAddress })
      const req = new IncomingMessage(socket)
      req.url = '/_next/mcp'
      req.headers.host = host
      const res = new ServerResponse(req)
      jest.spyOn(res, 'end').mockReturnValue(res)
      const next = jest.fn()
      const middleware = getMcpMiddleware(
        {} as Parameters<typeof getMcpMiddleware>[0]
      )

      await middleware(req, res, next)

      expect(res.statusCode).toBe(403)
      expect(res.end).toHaveBeenCalled()
      expect(next).not.toHaveBeenCalled()
    }
  )
})
