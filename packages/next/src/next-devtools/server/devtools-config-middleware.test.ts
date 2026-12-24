import { createServer, request as httpRequest } from 'http'
import type { AddressInfo } from 'net'
import { mkdtemp, readFile, rm } from 'fs/promises'
import { tmpdir } from 'os'
import { join } from 'path'

import type { DevToolsConfig } from '../dev-overlay/shared'
import {
  devToolsConfigMiddleware,
  getDevToolsConfig,
} from './devtools-config-middleware'

function startTestServer(distDir: string, onRequest?: () => void) {
  const signals: DevToolsConfig[] = []
  const middleware = devToolsConfigMiddleware({
    distDir,
    sendUpdateSignal: (config) => {
      signals.push(config)
    },
  })
  const server = createServer((req, res) => {
    onRequest?.()
    void middleware(req, res, () => {
      res.statusCode = 404
      res.end()
    }).catch((error) => {
      res.statusCode = 500
      res.end(String(error))
    })
  })

  return new Promise<{
    port: number
    signals: DevToolsConfig[]
    close: () => Promise<void>
  }>((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address() as AddressInfo
      resolve({
        port,
        signals,
        close: () =>
          new Promise<void>((closeResolve, closeReject) => {
            server.close((err) => (err ? closeReject(err) : closeResolve()))
          }),
      })
    })
  })
}

function sendConfigRequest(port: number, body: string) {
  return new Promise<number>((resolve, reject) => {
    const req = httpRequest(
      {
        hostname: '127.0.0.1',
        port,
        path: '/__nextjs_devtools_config',
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        agent: false,
      },
      (res) => {
        res.resume()
        res.once('end', () => resolve(res.statusCode ?? 0))
      }
    )
    req.once('error', reject)
    req.end(body)
  })
}

describe('devToolsConfigMiddleware', () => {
  let distDir: string

  beforeEach(async () => {
    distDir = await mkdtemp(join(tmpdir(), 'next-devtools-config-'))
  })

  afterEach(async () => {
    await rm(distDir, { recursive: true, force: true })
  })

  it('preserves updates when an earlier POST finishes streaming after a later POST', async () => {
    let resolveFirstRequestEntered!: () => void
    const firstRequestEntered = new Promise<void>((resolve) => {
      resolveFirstRequestEntered = resolve
    })

    const { port, signals, close } = await startTestServer(distDir, () => {
      resolveFirstRequestEntered()
    })
    try {
      const firstBody = JSON.stringify({
        requestInsights: { showInternal: true },
      })
      const splitIndex = Math.floor(firstBody.length / 2)

      let finishFirstRequest!: () => void
      const firstRequestOpen = new Promise<void>((resolve) => {
        finishFirstRequest = resolve
      })

      const firstResponse = new Promise<number>((resolve, reject) => {
        const req = httpRequest(
          {
            hostname: '127.0.0.1',
            port,
            path: '/__nextjs_devtools_config',
            method: 'POST',
            headers: {
              'Content-Type': 'application/json',
              'Transfer-Encoding': 'chunked',
            },
            agent: false,
          },
          (res) => {
            res.resume()
            res.once('end', () => resolve(res.statusCode ?? 0))
          }
        )
        req.once('error', reject)
        req.write(firstBody.slice(0, splitIndex), () => {
          void firstRequestOpen.then(() => {
            req.end(firstBody.slice(splitIndex))
          })
        })
      })

      // Wait until the middleware has started handling the first request before
      // sending the second request, so both requests overlap on the server.
      await firstRequestEntered

      const secondStatus = await sendConfigRequest(
        port,
        JSON.stringify({ requestInsights: { verbose: true } })
      )
      expect(secondStatus).toBe(204)

      finishFirstRequest()
      expect(await firstResponse).toBe(204)

      const saved = await getDevToolsConfig(distDir)
      expect(saved.requestInsights).toEqual({
        showInternal: true,
        verbose: true,
      })
      expect(signals.at(-1)?.requestInsights).toEqual({
        showInternal: true,
        verbose: true,
      })
    } finally {
      await close()
    }
  })

  it('serializes concurrent writes and reads without truncated JSON errors', async () => {
    const { port, close } = await startTestServer(distDir)
    const configPath = join(distDir, 'cache', 'next-devtools-config.json')
    try {
      const writes = [
        sendConfigRequest(
          port,
          JSON.stringify({ requestInsights: { showInternal: true } })
        ),
        sendConfigRequest(
          port,
          JSON.stringify({ requestInsights: { verbose: true } })
        ),
        sendConfigRequest(port, JSON.stringify({ theme: 'dark' })),
        sendConfigRequest(port, JSON.stringify({ disableDevIndicator: true })),
      ]
      const reads = Array.from({ length: 12 }, () => getDevToolsConfig(distDir))

      const [statuses] = await Promise.all([
        Promise.all(writes),
        Promise.all(reads),
      ])
      expect(statuses).toEqual([204, 204, 204, 204])

      const diskConfig = JSON.parse(await readFile(configPath, 'utf8'))
      expect(diskConfig).toEqual({
        requestInsights: {
          showInternal: true,
          verbose: true,
        },
        theme: 'dark',
        disableDevIndicator: true,
      })
    } finally {
      await close()
    }
  })

  it('rejects malformed payloads without blocking subsequent valid writes', async () => {
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    const { port, close } = await startTestServer(distDir)
    try {
      expect(await sendConfigRequest(port, '{not-json')).toBe(400)
      expect(
        await sendConfigRequest(port, JSON.stringify({ theme: 'invalid' }))
      ).toBe(400)
      expect(
        await sendConfigRequest(
          port,
          JSON.stringify({ requestInsights: { verbose: true } })
        )
      ).toBe(204)

      const saved = await getDevToolsConfig(distDir)
      expect(saved.requestInsights).toEqual({ verbose: true })
    } finally {
      errorSpy.mockRestore()
      await close()
    }
  })
})
