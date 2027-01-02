import { isNextStart, nextTestSetup, type NextInstance } from 'e2e-utils'
import { fetchViaRawHttp, retry } from 'next-test-utils'
import { join } from 'path'
import cheerio from 'cheerio'
import { computeCacheBustingSearchParam } from 'next/dist/shared/lib/router/utils/cache-busting-search-param'
import { withAdapterProxy } from '../native-proxy-go.util'

// Vercel provisions Go only when the adapter is enabled.
// @force-gate turbopack && (!vercel || adapter)
describe('native-proxy-go', () => {
  const { next } = nextTestSetup({ files: __dirname, skipStart: isNextStart })

  if (isNextStart) {
    beforeAll(async () => {
      try {
        await next.start()
      } catch (error) {
        // Retry fixture startup once when the Go compiler invalidates its
        // inputs during compilation.
        if (
          !next.cliOutput.includes(
            'Go route inputs changed during compilation;'
          )
        ) {
          throw error
        }
        await next.start()
      }
    })
  }

  // In development, the first request waits for a cold Go build of the
  // standard library and proxy.go. The flake job runs this suite three times
  // concurrently with an empty Go build cache, where that request has exceeded
  // the default 120s test timeout.
  const coldGoBuildTimeout = 180_000

  it(
    'continues to a JS handler and matches all paths',
    async () => {
      const response = await next.fetch('/native-proxy/inspect')
      expect(response.status).toBe(200)
      expect(response.headers.get('x-go-proxy')).toBe('yes')
      expect((await next.fetch('/')).headers.get('x-go-proxy')).toBe('yes')
    },
    coldGoBuildTimeout
  )

  it('returns a terminal response', async () => {
    const response = await next.fetch('/native-proxy/blocked')
    expect(response.status).toBe(403)
    expect(await response.text()).toBe('blocked by Go\n')
  })

  it('serves compressed terminal responses', async () => {
    // Middleware response processing strips encoded-body headers, so the body
    // must be decoded before reaching the client.
    const response = await next.fetch('/native-proxy/compressed')
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('compressed by Go')
  })

  it('rewrites paths and queries', async () => {
    const response = await next.fetch('/native-proxy/rewrite')
    expect(response.status).toBe(200)
    const $ = cheerio.load(await response.text())
    expect(JSON.parse($('#query').text())).toEqual({ rewritten: '1' })
  })

  it('redirects without following the destination', async () => {
    const response = await next.fetch('/native-proxy/redirect', {
      redirect: 'manual',
    })
    expect(response.status).toBe(307)
    expect(response.headers.get('location')).toMatch(/\/native-proxy\/inspect$/)
  })

  it('overrides and removes downstream request headers', async () => {
    const response = await next.fetch('/native-proxy/override', {
      headers: { 'x-client-remove': 'remove me' },
    })
    expect(await response.json()).toMatchObject({
      fromGo: 'overridden',
      removed: null,
    })
  })

  it('preserves repeated cookies', async () => {
    const response = await next.fetch('/native-proxy/cookies')
    expect(response.headers.get('set-cookie')).toContain('first=one')
    expect(response.headers.get('set-cookie')).toContain('second=two')
  })

  it('preserves streaming terminal responses', async () => {
    const response = await next.fetch('/native-proxy/stream')
    expect(response.status).toBe(201)
    expect(await response.text()).toBe('first\n' + 'go'.repeat(1000))
  })

  // These cases inspect or change local files or need separate hosted verification.
  // @force-gate !deploy
  describe('local checks', () => {
    testLocalProxy(next, isNextStart)
  })
})

function testLocalProxy(next: NextInstance, isNextStart: boolean) {
  it.each([undefined, 'Mon, 01 Jan 2001 00:00:00 GMT'])(
    'preserves the downstream request Date: %s',
    async (date) => {
      for (const path of ['/native-proxy/inspect', '/native-proxy/override']) {
        const response = await next.fetch(path, {
          headers: date ? { date } : {},
        })
        expect(await response.json()).toMatchObject({ date: date ?? null })
      }
    }
  )

  it('preserves an explicitly set proxy response Date', async () => {
    const date = 'Tue, 02 Jan 2001 00:00:00 GMT'
    const query = new URLSearchParams({ 'response-date': date })
    const response = await next.fetch(`/native-proxy/override?${query}`, {
      headers: { date: 'Mon, 01 Jan 2001 00:00:00 GMT' },
    })
    expect(await response.json()).toMatchObject({ date })
  })

  it.each(['/native-proxy/secure', '/native-proxy/secure.rsc'])(
    'protects the secure page through %s',
    async (path) => {
      const response = await next.fetch(path)
      expect(response.status).toBe(403)
      expect(await response.text()).toBe('protected\n')
    }
  )

  it.each(['POST', 'DELETE'])(
    'replays a large unread %s body',
    async (method) => {
      const body = 'a'.repeat(600 * 1024)
      const response = await next.fetch('/native-proxy/inspect', {
        method,
        body,
      })
      expect(response.status).toBe(200)
      expect((await response.json()).body).toBe(body)
      expect((await next.fetch('/native-proxy/inspect')).status).toBe(200)
    }
  )

  it('preserves the original Host for authorization and downstream handlers', async () => {
    const inspection = await fetchViaRawHttp(
      next.url,
      '/native-proxy/inspect',
      { headers: { host: 'admin.example.test' } }
    )
    expect(await inspection.json()).toMatchObject({
      host: 'admin.example.test',
    })
    expect(inspection.headers.get('x-go-host')).toBe('admin.example.test')

    const denied = await fetchViaRawHttp(next.url, '/native-proxy/host-gate')
    expect(denied.status).toBe(403)

    const response = await fetchViaRawHttp(
      next.url,
      '/native-proxy/host-gate',
      {
        headers: { host: 'admin.example.test' },
      }
    )
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ method: 'GET' })
  })

  it.each([
    { helper: 'Next', mode: 'nil' },
    { helper: 'Next', mode: 'replace' },
    { helper: 'Next', mode: 'empty' },
    { helper: 'Rewrite', mode: 'nil' },
    { helper: 'Rewrite', mode: 'replace' },
    { helper: 'Rewrite', mode: 'empty' },
  ])(
    '$helper applies WithRequestHeaders with $mode request headers',
    async ({ helper, mode }) => {
      const query = new URLSearchParams({
        headers: mode,
        rewrite: helper === 'Rewrite' ? '1' : '0',
      })
      const response = await next.fetch(`/native-proxy/options?${query}`, {
        method: 'DELETE',
        headers: { 'x-from-go': 'client', 'x-client-remove': 'original' },
        body: 'body with request header options',
      })
      expect(response.status).toBe(200)
      expect(response.headers.get('x-go-proxy')).toBe('yes')
      expect(await response.json()).toMatchObject({
        method: 'DELETE',
        body: 'body with request header options',
        fromGo:
          mode === 'nil' ? 'client' : mode === 'replace' ? 'options' : null,
        removed: mode === 'nil' ? 'original' : null,
      })
    }
  )

  it.each(['empty', 'replace'])(
    'keeps Host empty and the body intact for a Go route with %s headers',
    async (mode) => {
      const response = await next.fetch(
        `/native-proxy/options?headers=${mode}&rewrite=1&native=1`,
        {
          method: 'DELETE',
          headers: { 'x-original': 'remove me' },
          body: 'body after replacement',
        }
      )
      expect(response.status).toBe(200)
      expect(await response.json()).toEqual({
        host: '',
        body: 'body after replacement',
        fromGo: mode === 'replace' ? 'options' : '',
        original: '',
      })
    }
  )

  it.each(['Next', 'Rewrite'])(
    '%s preserves Flight headers when replacing request headers with an empty set',
    async (helper) => {
      const routerStateTree = encodeURIComponent(JSON.stringify(['', {}]))
      const query = new URLSearchParams({
        headers: 'empty',
        rewrite: helper === 'Rewrite' ? '1' : '0',
        _rsc: await computeCacheBustingSearchParam(
          '1',
          '/_tree',
          routerStateTree,
          undefined
        ),
      })
      const response = await next.fetch(`/native-proxy/options?${query}`, {
        redirect: 'manual',
        headers: {
          rsc: '1',
          'next-router-state-tree': routerStateTree,
          'next-router-prefetch': '1',
          'next-hmr-refresh': '1',
          'next-router-segment-prefetch': '/_tree',
          'x-client-remove': 'remove me',
        },
      })
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({
        removed: null,
        flight: {
          rsc: '1',
          routerStateTree,
          prefetch: '1',
          hmrRefresh: '1',
          segmentPrefetch: '/_tree',
        },
      })
    }
  )

  it.each(['next', 'rewrite'])(
    '%s uses the last WithRequestHeaders option',
    async (helper) => {
      const response = await next.fetch(
        `/native-proxy/options?headers=multiple&rewrite=${helper === 'rewrite' ? '1' : '0'}`
      )
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({ fromGo: 'last' })
      expect(response.headers.get('x-go-proxy')).toBe('yes')
    }
  )

  it.each([
    { path: 'cookie-state', override: '0' },
    { path: 'cookie-state', override: '1' },
    { path: 'cookie-rewrite', override: '0' },
    { path: 'cookie-rewrite', override: '1' },
  ])(
    'exposes proxy cookies in the same render for $path (header override: $override)',
    async ({ path, override }) => {
      const response = await next.fetch(
        `/native-proxy/${path}?override=${override}`,
        {
          headers: { cookie: 'first=old; untouched=kept' },
        }
      )
      expect(response.status).toBe(200)
      const cookies = response.headers.getSetCookie()
      expect(cookies).toEqual([
        expect.stringContaining('first=fresh;'),
        expect.stringContaining('second=new;'),
        expect.stringContaining('expiring=value;'),
      ])
      expect(cookies[0]).toContain('HttpOnly')
      expect(cookies[2]).toContain('Expires=Tue, 02 Jan 2035 03:04:05 GMT')
      expect(response.headers.get('x-middleware-set-cookie')).toBeNull()

      const $ = cheerio.load(await response.text())
      expect(JSON.parse($('#cookie-state').text())).toEqual({
        first: 'fresh',
        second: 'new',
        expiring: 'value',
        untouched: 'kept',
      })
    }
  )

  it.each(['POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'])(
    'replays a %s body consumed by Go and serves the following request',
    async (method) => {
      const response = await next.fetch('/native-proxy/body', {
        method,
        body: 'hello from ' + method,
      })
      expect(response.status).toBe(200)
      expect(response.headers.get('x-go-body')).toBe('hello from ' + method)
      expect(await response.json()).toMatchObject({
        method,
        body: 'hello from ' + method,
      })
      const following = await next.fetch('/native-proxy/inspect')
      expect(following.status).toBe(200)
      expect(following.headers.get('x-go-proxy')).toBe('yes')
    }
  )

  it.each(['?new=1', './target?new=1', '#section'])(
    'resolves relative redirects from the raw request URL: %s',
    async (destination) => {
      const query = new URLSearchParams({
        old: '1',
        'relative-location': destination,
      })
      const path = `/native-proxy/a%2Fb?${query}`
      const response = await next.fetch(path, { redirect: 'manual' })
      expect(response.status).toBe(307)
      const expected = new URL(destination, new URL(path, next.url))
      const actual = new URL(response.headers.get('location')!, next.url)
      expect(actual.pathname).toBe(expected.pathname)
      expect(actual.search).toBe(expected.search)
      expect(actual.hash).toBe(expected.hash)
    }
  )

  it('resolves relative rewrite paths without decoding encoded separators', async () => {
    const query = new URLSearchParams({ 'relative-rewrite': './inspect' })
    const response = await next.fetch(`/native-proxy/a%2Fb?${query}`)
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({ method: 'GET' })
    const encodedQuery = new URLSearchParams({ 'relative-rewrite': '?new=1' })
    const encoded = await next.fetch(`/api%2Fproxy-query?${encodedQuery}`)
    expect(encoded.status).toBe(404)
  })

  it('does not expose private worker authentication metadata', async () => {
    const response = await next.fetch('/native-proxy/inspect', {
      headers: {
        'x-next-internal-go-token': 'forged',
        'x-next-internal-go-rewrite-host': 'forged.example.test',
        'x-next-internal-test': 'internal value',
      },
    })
    expect(response.headers.get('x-private-token')).toBe('false')
  })

  // Artifact inspection and executing a build-host binary are self-hosted checks.
  if (isNextStart) {
    it('emits a Go middleware output whose PORT server runs without Next.js', async () => {
      await withAdapterProxy(next, async (origin) => {
        // Like Node.js proxies, Go proxies register no Edge functions.
        const middlewareManifest = JSON.parse(
          await next.readFile(
            '.next/server/middleware/middleware-manifest.json'
          )
        )
        expect(middlewareManifest.middleware).toEqual({})
        expect(middlewareManifest.functions).toEqual({})
        const output = JSON.parse(await next.readFile('go-proxy-output.json'))
        expect(output).toMatchObject({
          type: 'MIDDLEWARE',
          runtime: 'go',
          id: '/_middleware',
          pathname: '/_middleware',
          sourcePage: '/proxy',
        })
        // The instrumentation hook is built for Node.js, not the Go proxy.
        expect(await next.hasFile('.next/server/instrumentation.js')).toBe(true)
        expect(output.assets).toEqual({})
        expect(
          output.assetsHashes[join('.next', 'server', 'instrumentation.js')]
        ).toBeUndefined()
        expect(output.config.matchers).toEqual([
          expect.objectContaining({ source: '/:path*' }),
        ])
        const appPages = JSON.parse(
          await next.readFile('go-app-pages-output.json')
        )
        expect(appPages).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ pathname: '/native-proxy/secure.rsc' }),
          ])
        )
        const rewrite = await fetch(`${origin}/native-proxy/rewrite`)
        expect(rewrite.headers.get('x-middleware-rewrite')).toBe(
          `${origin}/api/proxy-query?rewritten=1`
        )
        const body = await fetch(`${origin}/native-proxy/body`, {
          method: 'POST',
          body: 'hosted body',
        })
        expect(body.headers.get('x-go-body')).toBe('hosted body')
        for (const path of [
          '/native-proxy/secure',
          '/native-proxy/secure.rsc',
        ]) {
          const response = await fetch(`${origin}${path}`)
          expect(response.status).toBe(403)
          expect(response.headers.get('x-middleware-next')).toBeNull()
        }
        for (const path of ['cookie-state', 'cookie-rewrite']) {
          const response = await fetch(`${origin}/native-proxy/${path}`)
          const cookies = response.headers.getSetCookie()
          expect(cookies).toHaveLength(3)
          expect(response.headers.get('x-middleware-set-cookie')).toBe(
            cookies.join(',')
          )
        }
        for (const [parameter, header] of [
          ['relative-location', 'location'],
          ['relative-rewrite', 'x-middleware-rewrite'],
        ]) {
          for (const destination of ['?new=1', './target?new=1', '#section']) {
            const url = new URL(`${origin}/native-proxy/a%2Fb`)
            url.search = new URLSearchParams({
              old: '1',
              [parameter]: destination,
            }).toString()
            // Only Next.js may choose the resolution host. A forged internal
            // header must not turn this into an external destination.
            const response = await fetch(url, {
              redirect: 'manual',
              headers: { 'x-next-internal-go-rewrite-host': 'evil.example' },
            })
            expect(response.headers.get(header)).toBe(
              new URL(destination, url).href
            )
          }
        }
        const forged = await fetch(`${origin}/native-proxy/inspect`, {
          headers: { 'x-next-internal-test': 'internal value' },
        })
        expect(forged.headers.get('x-private-token')).toBe('false')
      })
    })
  }
  it('identifies conflicting Proxy files', async () => {
    await next.stop()
    await next.patchFile('proxy.ts', 'export function proxy() {}')
    try {
      const [result] = await Promise.allSettled([next.start()])
      if (isNextStart) expect(result.status).toBe('rejected')
      // Dev may announce readiness before the watch aggregation reports it.
      await retry(() => {
        expect(next.cliOutput).toContain('Multiple Proxy files detected')
        expect(next.cliOutput).toContain('./proxy.go')
        expect(next.cliOutput).toContain('./proxy.ts')
      })
    } finally {
      await next.deleteFile('proxy.ts')
    }
  })

  it('ignores proxy.go unless experimental.goRoutes is enabled', async () => {
    // An unrelated Go file at the root must not affect JavaScript proxies.
    await next.stop()
    // This case disables Go handlers as well as Proxy. Move the handler used
    // by the header-override cases out of the app while the flag is disabled.
    await next.renameFolder('app/native-proxy/native', 'disabled-native-route')
    const config = await next.readFile('next.config.ts')
    await next.patchFile(
      'next.config.ts',
      config.replace('goRoutes: true', 'goRoutes: false')
    )
    await next.patchFile(
      'proxy.ts',
      `import { NextResponse } from 'next/server'
       export function proxy() {
         const response = NextResponse.next()
         response.headers.set('x-js-proxy', 'yes')
         return response
       }`
    )
    try {
      await next.start()
      const response = await next.fetch('/native-proxy/inspect')
      expect(response.status).toBe(200)
      expect(response.headers.get('x-js-proxy')).toBe('yes')
      expect(response.headers.get('x-go-proxy')).toBeNull()
      expect(next.cliOutput).not.toContain('Multiple Proxy files detected')
    } finally {
      await next.stop()
      await next.deleteFile('proxy.ts')
      await next.patchFile('next.config.ts', config)
      await next.renameFolder(
        'disabled-native-route',
        'app/native-proxy/native'
      )
    }
  })
}
