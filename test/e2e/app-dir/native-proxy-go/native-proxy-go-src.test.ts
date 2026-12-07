import { nextTestSetup } from 'e2e-utils'
import { request } from 'http'
import { join } from 'path'
import {
  expectProxyGoError,
  pagesRouterError,
  startOrBuild,
} from '../native-proxy-go.util'

// @force-gate turbopack && (!vercel || adapter)
describe('native-proxy-go in src with Go route handlers', () => {
  const { next, isNextDev } = nextTestSetup({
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

  // @force-gate !deploy
  it('requires Proxy to be declared in proxy.go instead of a sibling', async () => {
    await next.stop()
    const proxy = await next.readFile('src/proxy.go')
    const helper = await next.readFile('src/proxy-handler.go')
    try {
      await next.patchFile('src/proxy.go', 'package proxy\n')
      await next.patchFile(
        'src/proxy-handler.go',
        helper +
          '\nfunc Proxy(w http.ResponseWriter, r *http.Request) { proxyHandler(w, r) }\n'
      )
      await expectProxyGoError(
        next,
        isNextDev,
        'proxy.go must declare func Proxy(http.ResponseWriter, *http.Request)'
      )
    } finally {
      await next.patchFile('src/proxy.go', proxy)
      await next.patchFile('src/proxy-handler.go', helper)
    }
  })

  // @force-gate !deploy
  it('rejects src/pages routes with src/proxy.go', async () => {
    await next.stop()
    await next.patchFile(
      'src/pages/legacy.tsx',
      'export default function Page() { return null }'
    )
    try {
      await expectProxyGoError(next, isNextDev, pagesRouterError)
    } finally {
      await next.deleteFile('src/pages/legacy.tsx')
    }
  })

  // @force-gate !deploy
  it('serves route.go alongside the Pages Router without proxy.go', async () => {
    await next.stop()
    const proxy = await next.readFile('src/proxy.go')
    await next.deleteFile('src/proxy.go')
    await next.patchFile(
      'src/pages/legacy.tsx',
      'export default function Page() { return <p>legacy page</p> }'
    )
    try {
      const { ok, output } = await startOrBuild(next, isNextDev, async () => {
        const native = await next.fetch('/native-proxy/native')
        const legacy = await next.fetch('/legacy')
        return (
          native.status === 200 &&
          (await native.text()) === 'native handler: ' &&
          (await legacy.text()).includes('legacy page')
        )
      })
      expect(output).not.toContain('Unable to compile')
      expect(ok).toBe(true)
      if (!isNextDev) {
        await next.start({ skipBuild: true })
        const native = await next.fetch('/native-proxy/native')
        expect(await native.text()).toBe('native handler: ')
        expect(await (await next.fetch('/legacy')).text()).toContain(
          'legacy page'
        )
        await next.stop()
      }
    } finally {
      await next.deleteFile('src/pages/legacy.tsx')
      await next.patchFile('src/proxy.go', proxy)
    }
  })
})
