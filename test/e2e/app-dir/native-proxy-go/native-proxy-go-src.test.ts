import { nextTestSetup } from 'e2e-utils'
import { request } from 'http'
import { join } from 'path'

// @force-gate turbopack && (!vercel || adapter)
describe('native-proxy-go in src with Go route handlers', () => {
  const { next } = nextTestSetup({
    files: join(__dirname, 'src-fixture'),
  })

  // The explicit chunking checks use the local HTTP connection.
  // @force-gate !deploy
  describe('request body framing', () => {
    it.each(['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])(
      'forwards %s bodies to Go routes after continuation, overrides and rewrites',
      async (method) => {
        const body = JSON.stringify({ message: 'ordinary request body' })
        for (const path of [
          '/native-proxy/native',
          '/native-proxy/native?override=1',
          '/native-proxy/rewrite',
        ]) {
          const response = await next.fetch(path, { method, body })
          expect(response.status).toBe(200)
          expect(await response.json()).toEqual({ method, body })
          expect((await next.fetch('/native-proxy/native')).status).toBe(200)

          // Explicit client chunking exercises framing even without an override.
          const chunked = await new Promise<{ status: number; body: string }>(
            (resolve, reject) => {
              const req = request(
                next.url + path,
                {
                  method,
                  headers: { 'transfer-encoding': 'chunked' },
                },
                (res) => {
                  const chunks: Buffer[] = []
                  res.on('data', (chunk) => chunks.push(chunk))
                  res.once('error', reject)
                  res.on('end', () =>
                    resolve({
                      status: res.statusCode!,
                      body: Buffer.concat(chunks).toString(),
                    })
                  )
                }
              )
              req.once('error', reject)
              req.end(body)
            }
          )
          expect(chunked.status).toBe(200)
          expect(JSON.parse(chunked.body)).toEqual({ method, body })
          expect((await next.fetch('/native-proxy/native')).status).toBe(200)
        }
      }
    )
  })

  it('runs src/proxy.go before a Go handler', async () => {
    // goRoutes alone enables the proxy, with an all-paths matcher by default.
    expect((await next.fetch('/')).headers.get('x-src-proxy')).toBe('yes')
    const response = await next.fetch('/native-proxy/native')
    expect(response.status).toBe(200)
    expect(response.headers.get('x-src-proxy')).toBe('yes')
    expect(await response.text()).toBe('native handler: ')
  })

  it('rewrites to a Go handler with request-header overrides', async () => {
    const response = await next.fetch('/native-proxy/rewrite')
    expect(response.status).toBe(200)
    expect(response.headers.get('x-src-proxy')).toBe('yes')
    expect(await response.text()).toBe('native handler: proxy')
  })
})
