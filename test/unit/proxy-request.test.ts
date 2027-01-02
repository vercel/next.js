import { once } from 'node:events'
import { createServer, get, type RequestListener, type Server } from 'node:http'
import { parse } from 'node:url'
import { proxyRequest } from 'next/dist/server/lib/router-utils/proxy-request'
import { createPromiseWithResolvers } from 'next/dist/shared/lib/promise-with-resolvers'

describe('proxyRequest', () => {
  const servers: Server[] = []

  async function listen(handleRequest: RequestListener) {
    const server = createServer(handleRequest)
    servers.push(server)
    server.listen(0, '127.0.0.1')
    await once(server, 'listening')
    const address = server.address()
    if (!address || typeof address === 'string') {
      throw new Error('Expected an HTTP server address')
    }
    return `http://127.0.0.1:${address.port}`
  }

  afterEach(async () => {
    await Promise.all(
      servers.splice(0).map(
        (server) =>
          new Promise<void>((resolve) => {
            server.close(() => resolve())
            server.closeAllConnections()
          })
      )
    )
  })

  it('stays within the response listener limit while proxying', async () => {
    const target = await listen((_req, res) => res.end('proxied'))
    const listenerCount = createPromiseWithResolvers<{
      peak: number
      limit: number
    }>()
    const proxy = await listen((req, res) => {
      let peak = 0
      res.on('newListener', (event) => {
        if (event === 'close') {
          peak = Math.max(peak, res.listenerCount('close') + 1)
        }
      })
      // Represent listeners from the router and request instrumentation.
      for (let i = 0; i < 4; i++) {
        res.on('close', () => {})
      }
      res.once('finish', () => {
        listenerCount.resolve({ peak, limit: res.getMaxListeners() })
      })
      proxyRequest(req, res, parse(target, true)).catch(listenerCount.reject)
    })

    const response = await fetch(proxy)
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('proxied')
    const { peak, limit } = await listenerCount.promise
    expect(peak).toBeLessThanOrEqual(limit)
  })

  it.each(['before headers', 'during streaming'])(
    'closes the upstream connection when the client disconnects %s',
    async (phase) => {
      const upstreamStarted = createPromiseWithResolvers<void>()
      const upstreamClosed = createPromiseWithResolvers<void>()
      const target = await listen((_req, res) => {
        res.once('close', () => upstreamClosed.resolve())
        upstreamStarted.resolve()
        if (phase === 'during streaming') {
          res.write('first chunk')
        }
      })
      const proxy = await listen((req, res) => {
        proxyRequest(req, res, parse(target, true)).catch(() => res.destroy())
      })
      const client = get(proxy)
      client.on('error', () => {})

      try {
        if (phase === 'during streaming') {
          const [response] = await once(client, 'response')
          await once(response, 'data')
        } else {
          await upstreamStarted.promise
        }
        client.destroy()
        await upstreamClosed.promise
      } finally {
        client.destroy()
      }
    }
  )
})
