import { fetchViaHTTP, fetchViaRawHttp, retry } from 'next-test-utils'
import { request } from 'http'
import { promises as fs } from 'fs'
import { join } from 'path'
import {
  expectAutomaticMethods,
  expectExplicitMethods,
  expectParameterParity,
  setupNativeGoRouteTest,
} from '../native-route-go-utils'

// Vercel provisions Go only when the adapter is enabled.
// @force-gate turbopack && (!vercel || adapter)
describe('native-route-go', () => {
  const { next, isNextStart, data, lifecyclePid } =
    setupNativeGoRouteTest(__dirname)
  // A first native request waits for a cold Go build of the toolchain helper, the standard
  // library and the route. CI runs this suite three times concurrently with an empty Go build
  // cache, where that request has taken up to 168s, beyond the default 120s test timeout.
  const coldGoBuildTimeout = 180_000
  // The hosted response does not yet merge the proxy's Vary header into Go's.
  // @force-gate !deploy
  it(
    'serves native methods, params, headers, cookies, query, and streamed request bodies',
    async () => {
      const response = await next.fetch('/native/a%20b?key=one&key=two', {
        method: 'POST',
        body: 'request body',
      })
      expect(response.status).toBe(201)
      expect(response.headers.get('x-handled-by')).toBe('POST')
      expect(response.headers.get('x-native-route')).toBe('yes')
      expect(response.headers.get('set-cookie')).toContain('first=1')
      expect(response.headers.get('set-cookie')).toContain('second=2')
      const vary = response.headers.get('vary')
      expect(vary).toContain('X-Go')
      expect(vary).not.toContain('X-Proxy')
      expect(response.headers.get('link')).toContain('</proxy.css>')
      expect(response.headers.get('link')).toContain('</go.css>')
      expect(await response.json()).toMatchObject({
        id: 'a b',
        method: 'POST',
        query: 'key=one&key=two',
        body: 'request body',
        sibling: 'sibling-v1',
        dependency: 'transitive-v1',
        embedded: 'embedded-v1',
        proxy: '1',
      })
      const get = await next.fetch('/native/get?omit-vary=1')
      expect(get.status).toBe(201)
      expect(get.headers.get('x-handled-by')).toBe('GET')
      expect(get.headers.get('vary')).toContain('X-Proxy')
      expect((await get.json()).method).toBe('GET')
      const head = await next.fetch('/native/head', { method: 'HEAD' })
      expect(head.status).toBe(201)
      expect(head.headers.get('x-handled-by')).toBe('GET')
      expect(await head.text()).toBe('')
      const options = await next.fetch('/native/options', { method: 'OPTIONS' })
      expect(options.status).toBe(204)
      expect(options.headers.get('allow')).toBe('GET, HEAD, OPTIONS, POST')
      // helper.go declares DELETE, but only route.go declares HTTP handlers.
      expect(
        (await next.fetch('/native/method', { method: 'DELETE' })).status
      ).toBe(405)
    },
    coldGoBuildTimeout
  )
  // @force-gate !deploy
  it(
    'finishes oversized proxied uploads when proxy copies the original Content-Length',
    async () => {
      // Compile the route first, so the abort timeout below only bounds the upload itself.
      await data('/native/upload')
      const response = await next.fetch('/native/upload', {
        method: 'POST',
        body: 'x'.repeat(128 * 1024),
        signal: AbortSignal.timeout(10_000),
      })
      expect(response.status).toBe(201)
      const result = await response.json()
      expect(result.body.length).toBeLessThanOrEqual(64 * 1024)
      expect(result.contentLength).toBe(result.body.length)
      expect(result.proxy).toBe('1')
    },
    coldGoBuildTimeout
  )
  it('dispatches every declared method and automatically implements HEAD and sorted OPTIONS', async () => {
    await expectAutomaticMethods((method) => next.fetch('/methods', { method }))
  })
  it('prefers explicit HEAD and OPTIONS handlers and rejects missing methods', async () => {
    await expectExplicitMethods((method) =>
      next.fetch('/explicit-methods', { method })
    )
  })
  it(
    'responds with 405 for TRACE on a Go route',
    async () => {
      // Fetch forbids TRACE, so send the request through Node's HTTP client.
      const response = await fetchViaRawHttp(next.url, '/explicit-methods', {
        method: 'TRACE',
      })
      expect(response.status).toBe(405)
    },
    coldGoBuildTimeout
  )
  // Rewrites to dynamic Go routes return 404 on Vercel adapter previews.
  // @gate !vercel
  it('uses Node routing, rewrites and proxy exactly once and coexists with JS and Pages', async () => {
    expect(await data('/rewritten/rewritten')).toMatchObject({
      id: 'rewritten',
      proxy: '1',
    })
    expect(await data('/proxy-target')).toMatchObject({
      id: 'proxy',
      proxy: '1',
    })
    expect(await (await next.fetch('/catch/one/two%20three')).json()).toEqual([
      'one',
      'two three',
    ])
    expect(await (await next.fetch('/js')).json()).toEqual({ language: 'js' })
    expect(await next.render('/legacy')).toContain('legacy page')
    expect(await next.render('/')).toContain('hello world')
  })
  // @force-gate !deploy
  it('reuses the process and ignores forged native metadata', async () => {
    const first = await data()
    expect((await data()).pid).toBe(first.pid)
    const response = await fetchViaRawHttp(next.url, '/native/trusted', {
      headers: {
        connection: 'x-next-internal-go-token',
        'x-next-internal-go-token': 'forged',
        'x-next-internal-test': 'internal value',
      },
    })
    expect(response.status).toBe(201)
    const result = await response.json()
    expect(result.id).toBe('trusted')
    expect(result.privateMetadata).toBe(false)
    for (const headers of [
      {},
      { 'x-next-internal-go-token': 'wrong' },
    ] as Record<string, string>[]) {
      const direct = await fetchViaHTTP(
        `http://${result.address}`,
        '/native/trusted',
        undefined,
        { headers }
      )
      expect(direct.status).toBe(403)
    }
  })
  it('matches Next parameter decoding and normalization', async () => {
    for (const pattern of [
      '/native/[id]',
      '/catch/[...slug]',
      '/adapter-optional/[[...slug]]',
    ]) {
      await expectParameterParity(pattern, (path) => next.fetch(path))
    }
  })
  // Rewrites to dynamic Go routes return 404 on Vercel adapter previews.
  // @gate !vercel
  it('passes the rewritten destination URL and derives parameters from it', async () => {
    for (const [source, destination, id] of [
      ['/alias', '/native/123', '123'],
      ['/rewritten/a%2Fb', '/native/a%2Fb', 'a/b'],
      ['/native/original', '/native/rewritten', 'rewritten'],
      ['/proxy-target', '/native/proxy', 'proxy'],
    ]) {
      expect(await data(`${source}?key=one&key=two`)).toMatchObject({
        id,
        path: destination,
        requestURI: `${destination}?key=one&key=two`,
        query: 'key=one&key=two',
      })
    }
    const catchAll = await next.fetch('/catch-alias/one%2Ftwo/three%20four')
    expect(catchAll.status).toBe(200)
    expect(await catchAll.json()).toEqual(['one/two', 'three four'])
    for (const [source, destination, params] of [
      ['/optional-alias', '/adapter-optional', null],
      [
        '/optional-alias/one%2Ftwo/three%20four',
        '/adapter-optional/one%2Ftwo/three%20four',
        ['one/two', 'three four'],
      ],
    ] as const) {
      const response = await next.fetch(`${source}?key=one&key=two`)
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({
        params,
        path: destination,
        requestURI: `${destination}?key=one&key=two`,
        query: 'key=one&key=two',
      })
    }
    const response = await next.fetch('/static-alias?key=one&key=two')
    expect(response.status).toBe(200)
    expect(await response.json()).toMatchObject({
      path: '/adapter-static',
      requestURI: '/adapter-static?key=one&key=two',
      query: 'key=one&key=two',
    })
  })
  // @force-gate !deploy
  it('includes basePath in rewritten Go destination URLs', async () => {
    const config = await next.readFile('next.config.ts')
    try {
      await next.stop()
      await next.patchFile(
        'next.config.ts',
        config.replace(
          'experimental:',
          "basePath: '/go-base',\n  experimental:"
        )
      )
      await next.start()
      expect(await data('/go-base/rewritten/a%2Fb?sort=asc')).toMatchObject({
        id: 'a/b',
        path: '/go-base/native/a%2Fb',
        requestURI: '/go-base/native/a%2Fb?sort=asc',
        query: 'sort=asc',
      })
      const response = await next.fetch(
        '/go-base/optional-alias/one%2Ftwo/three%20four?sort=asc'
      )
      expect(response.status).toBe(200)
      expect(await response.json()).toMatchObject({
        params: ['one/two', 'three four'],
        path: '/go-base/adapter-optional/one%2Ftwo/three%20four',
        requestURI: '/go-base/adapter-optional/one%2Ftwo/three%20four?sort=asc',
        query: 'sort=asc',
      })
    } finally {
      await next.stop()
      await next.patchFile('next.config.ts', config)
      await next.start()
    }
  })
  // @force-gate !deploy
  it('preserves repeated request headers and cancels streaming responses', async () => {
    await new Promise<void>((resolve, reject) => {
      const req = request(
        next.url + '/native/repeated',
        { headers: { 'x-repeated': ['one', 'two'], constructor: 'safe' } },
        (res) => {
          let body = ''
          res.on('data', (chunk) => {
            body += chunk
          })
          res.on('end', () => {
            try {
              expect(JSON.parse(body).repeated).toEqual(['one', 'two'])
              resolve()
            } catch (err) {
              reject(err)
            }
          })
        }
      )
      req.on('error', reject)
      req.end()
    })
    await new Promise<void>((resolve, reject) => {
      const req = request(next.url + '/native/stream?stream=1', (res) => {
        res.once('data', (chunk) => {
          expect(chunk.toString()).toBe('first')
          res.destroy()
          resolve()
        })
      })
      req.on('error', reject)
      req.end()
    })
    expect((await data()).id).toBe('example')
  })
  // @force-gate !deploy
  it('recovers after a native process crash', async () => {
    const first = await data()
    expect((await next.fetch('/native/crash?crash=1')).status).toBe(500)
    await retry(async () => {
      expect((await data()).pid).not.toBe(first.pid)
    })
  })
  if (isNextStart) {
    it('serves every Go route from one production worker', async () => {
      const manifest: Record<string, string> = JSON.parse(
        await next.readFile('.next/server/app-paths-manifest.json')
      )
      const executables = new Set<string>()
      for (const [page, entry] of Object.entries(manifest)) {
        if (!entry.endsWith('.native.json')) continue
        const descriptor = JSON.parse(
          await next.readFile('.next/server/' + entry)
        )
        executables.add(descriptor.executable)
        // The compiler records the route ID that selects this handler.
        if (page === '/(group)/native/[id]/route') {
          expect(descriptor.route).toBe('/native/[id]')
        }
        if (page === '/adapter-special/café a 100%/route') {
          expect(descriptor.route).toBe('/adapter-special/café a 100%')
        }
      }
      expect([...executables]).toEqual([expect.stringMatching(/^go-routes-/)])
      // Next.js names the routed handler; the shared process serves both.
      expect(await lifecyclePid()).toBe((await data()).pid)
    })

    // Next.js names the routed handler's ID in x-matched-path and replaces
    // every value the client sent, in any letter case, so a client cannot
    // choose another handler compiled into the shared executable.
    async function expectForgedRoutingIgnored() {
      const url = new URL(next.url)
      const forged = [
        'X-Matched-Path',
        '/adapter-static',
        'x-matched-path',
        '/catch/[...slug]',
        'X-MATCHED-PATH',
        '/native/[id]',
      ]
      const get = (path: string) =>
        new Promise<{ status: number; body: string }>((resolve, reject) => {
          const req = request(
            {
              host: url.hostname,
              port: url.port,
              path,
              // A raw header list keeps repeated fields and their letter case.
              // Node accepts it, though its types only list a header object.
              headers: ['Host', url.host, ...forged] as unknown as Record<
                string,
                string
              >,
            },
            (res) => {
              let body = ''
              res.setEncoding('utf8')
              res.on('data', (chunk) => (body += chunk))
              res.on('end', () => resolve({ status: res.statusCode!, body }))
            }
          )
          req.on('error', reject)
          req.end()
        })
      for (const [path, status, expected] of [
        ['/adapter-static', 200, { path: '/adapter-static' }],
        ['/native/one', 201, { id: 'one', privateMetadata: false }],
        ['/catch/one/two', 200, ['one', 'two']],
        ['/adapter-optional', 200, { params: null }],
        ['/adapter-optional/one/two', 200, { params: ['one', 'two'] }],
      ] as const) {
        const response = await get(path)
        expect(response.status).toBe(status)
        const body = JSON.parse(response.body)
        if (Array.isArray(expected)) {
          expect(body).toEqual(expected)
        } else {
          expect(body).toMatchObject(expected)
        }
      }
    }

    it('selects the routed Go handler and ignores client x-matched-path values', async () => {
      await expectForgedRoutingIgnored()
    })

    it('ignores client x-matched-path values when the router keeps internal headers', async () => {
      // With NEXT_PRIVATE_TEST_HEADERS, router-server keeps internal headers
      // such as x-matched-path, so only the route.go proxy (proxyNativeRequest)
      // stands between the client and the executable's route selection.
      // Hosted ingress strips those client headers before they reach Next.js,
      // so a deployment cannot exercise this inner proxy boundary in isolation.
      await next.stop()
      try {
        await next.start({
          skipBuild: true,
          env: { NEXT_PRIVATE_TEST_HEADERS: '1' },
        })
        await expectForgedRoutingIgnored()
      } finally {
        await next.stop()
        await next.start({ skipBuild: true })
      }
    })

    it('retries a transient worker startup failure in production', async () => {
      const trace = await next.readJSON('.next/next-server.js.nft.json')
      for (const filename of [
        'native-route.external.js',
        'native-route-proxy.js',
      ]) {
        expect(
          trace.files.some((file: string) =>
            file.replace(/\\/g, '/').endsWith(filename)
          )
        ).toBe(true)
      }
      await next.stop()
      try {
        await next.start({
          skipBuild: true,
          env: {
            NEXT_TEST_GO_STARTUP_FAIL_ONCE_PATH: join(
              next.testDir,
              'startup-once'
            ),
          },
        })
        expect((await next.fetch('/native/first-start')).status).toBe(500)
        expect((await data('/native/retried-start')).id).toBe('retried-start')
      } finally {
        await next.stop()
        await next.start({ skipBuild: true })
      }
    })

    it('starts relocated output without a Go toolchain', async () => {
      const manifest = JSON.parse(
        await next.readFile('.next/server/app-paths-manifest.json')
      )
      const entry = manifest['/(group)/native/[id]/route']
      const descriptor = JSON.parse(
        await next.readFile('.next/server/' + entry)
      )
      const trace = JSON.parse(
        await next.readFile('.next/server/' + entry + '.nft.json')
      )
      expect(trace.files).toHaveLength(1)
      expect(trace.files[0]).toContain('go-routes-')
      const metadata = await fs.stat(
        join(next.testDir, '.next/server', descriptor.executable)
      )
      if (process.platform !== 'win32')
        expect(metadata.mode & 0o111).not.toBe(0)
      await next.stop()
      await next.renameFolder('.next', '.next-relocated')
      const config = await next.readFile('next.config.ts')
      await next.patchFile(
        'next.config.ts',
        config.replace(
          'experimental:',
          "distDir: '.next-relocated',\n  experimental:"
        )
      )
      await next.start({
        skipBuild: true,
        env: { TURBOPACK_GO: '/missing-go-toolchain' },
      })
      expect((await data()).id).toBe('example')
    })
  }
})
