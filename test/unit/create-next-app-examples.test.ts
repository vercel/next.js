import http from 'node:http'
import type { AddressInfo } from 'node:net'
import {
  downloadTarStream,
  isUrlOk,
} from '../../packages/create-next-app/helpers/examples'

describe('create-next-app examples helpers', () => {
  let server: http.Server | undefined

  afterEach(async () => {
    if (server) {
      server.closeAllConnections()
      await new Promise<void>((resolve) => server!.close(() => resolve()))
      server = undefined
    }
  })

  async function startServer(
    handler: http.RequestListener
  ): Promise<{ url: string }> {
    server = http.createServer(handler)
    await new Promise<void>((resolve) =>
      server!.listen(0, '127.0.0.1', resolve)
    )
    const { port } = server.address() as AddressInfo
    return { url: `http://127.0.0.1:${port}` }
  }

  it('retries transient 5xx and 429 HEAD responses in isUrlOk', async () => {
    let attempts = 0
    const { url } = await startServer((_req, res) => {
      attempts++
      if (attempts === 1) {
        res.statusCode = 503
        res.end()
        return
      }
      if (attempts === 2) {
        res.statusCode = 429
        res.end()
        return
      }
      res.statusCode = 200
      res.end()
    })

    await expect(isUrlOk(`${url}/example`)).resolves.toBe(true)
    expect(attempts).toBe(3)
  })

  it('retries transient connection resets in isUrlOk', async () => {
    let attempts = 0
    const { url } = await startServer((req, res) => {
      attempts++
      if (attempts === 1) {
        req.socket.destroy()
        return
      }
      res.statusCode = 200
      res.end()
    })

    await expect(isUrlOk(`${url}/example`)).resolves.toBe(true)
    expect(attempts).toBe(2)
  })

  it('does not retry definitive 404 responses in isUrlOk', async () => {
    let attempts = 0
    const { url } = await startServer((_req, res) => {
      attempts++
      res.statusCode = 404
      res.end()
    })

    await expect(isUrlOk(`${url}/missing`)).resolves.toBe(false)
    expect(attempts).toBe(1)
  })

  it('rejects non-OK responses in downloadTarStream with the HTTP status', async () => {
    const { url } = await startServer((_req, res) => {
      res.statusCode = 502
      res.end('Bad Gateway')
    })

    await expect(downloadTarStream(`${url}/archive.tar.gz`)).rejects.toThrow(
      `Failed to download: ${url}/archive.tar.gz (status 502)`
    )
  })

  it('streams the response body for 200 responses in downloadTarStream', async () => {
    const { url } = await startServer((_req, res) => {
      res.statusCode = 200
      res.end('tarball-bytes')
    })

    const stream = await downloadTarStream(`${url}/archive.tar.gz`)
    const chunks: Buffer[] = []
    for await (const chunk of stream) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk))
    }
    expect(Buffer.concat(chunks).toString('utf8')).toBe('tarball-bytes')
  })
})
