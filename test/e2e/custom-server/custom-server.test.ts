import { nextTestSetup } from 'e2e-utils'
import { fetchViaRawHttp, renderViaRawHTTP, retry } from 'next-test-utils'
import cheerio from 'cheerio'
import {
  describeCustomServer,
  sharedDeps,
  sharedNodeEnv,
  deprecatedWarning,
} from '../custom-server-test-utils'

describeCustomServer(({ useHttps, tlsOpts }) => {
  // These tests start a custom Next.js server (server.js),
  // which is not supported in deploy mode.
  // @force-gate !deploy
  describe('with dynamic assetPrefix', () => {
    const { next } = nextTestSetup({
      files: __dirname,
      startCommand: 'node server.js',
      serverReadyPattern: /- Local:/,
      env: { USE_HTTPS: useHttps, NODE_ENV: sharedNodeEnv },
      dependencies: sharedDeps,
      disableAutoSkewProtection: true,
    })

    it('should render the custom 404 page for an unmatched request', async () => {
      const response = await fetchViaRawHttp(
        next.url,
        '/does-not-exist',
        tlsOpts
      )

      expect(response.status).toBe(404)
      expect(await response.text()).toContain('made it to 404')
    })

    it('should serve internal file from render', async () => {
      const html = await renderViaRawHTTP(
        next.url,
        '/static/hello.txt',
        tlsOpts
      )
      expect(html).toMatch(/hello world/)
    })

    it('should handle render with undefined query', async () => {
      const html = await renderViaRawHTTP(next.url, '/no-query', tlsOpts)
      expect(html).toMatch(/"query":/)
    })

    it('should set the assetPrefix dynamically', async () => {
      const normalUsage = await renderViaRawHTTP(next.url, '/asset', tlsOpts)
      expect(normalUsage).not.toMatch(/127\.0\.0\.1/)

      const dynamicUsage = await renderViaRawHTTP(
        next.url,
        '/asset?setAssetPrefix=1',
        tlsOpts
      )
      expect(dynamicUsage).toMatch(/127\.0\.0\.1/)
      await retry(async () => {
        expect(next.cliOutput).toContain(deprecatedWarning('setAssetPrefix'))
      })
    })

    it('should handle null assetPrefix accordingly', async () => {
      const normalUsage = await renderViaRawHTTP(
        next.url,
        '/asset?setEmptyAssetPrefix=1',
        tlsOpts
      )
      expect(normalUsage).toMatch(/"\/_next/)
    })

    it('should set the assetPrefix to a given request', async () => {
      for (let lc = 0; lc < 10; lc++) {
        // Make requests sequential to avoid race condition with setAssetPrefix
        const normalUsage = await renderViaRawHTTP(next.url, '/asset', tlsOpts)
        const dynamicUsage = await renderViaRawHTTP(
          next.url,
          '/asset?setAssetPrefix=1',
          tlsOpts
        )

        expect(normalUsage).not.toMatch(/127\.0\.0\.1/)
        expect(dynamicUsage).toMatch(/127\.0\.0\.1/)
      }

      await retry(async () => {
        expect(
          next.cliOutput.split(deprecatedWarning('setAssetPrefix')).length - 1
        ).toBe(1)
      })
    })

    it('should render nested index', async () => {
      const html = await renderViaRawHTTP(next.url, '/dashboard', tlsOpts)
      expect(html).toMatch(/made it to dashboard/)
      await retry(async () => {
        expect(next.cliOutput).toContain(deprecatedWarning('render'))
      })
    })

    it('should warn once for repeated render calls', async () => {
      await renderViaRawHTTP(next.url, '/dashboard', tlsOpts)
      await renderViaRawHTTP(next.url, '/dashboard', tlsOpts)

      await retry(async () => {
        expect(
          next.cliOutput.split(deprecatedWarning('render')).length - 1
        ).toBe(1)
      })
    })

    it('should handle custom urls with requests handler', async () => {
      const html = await renderViaRawHTTP(
        next.url,
        '/custom-url-with-request-handler',
        tlsOpts
      )
      expect(html).toMatch(/made it to dashboard/)
    })

    it.skip('should contain customServer in NEXT_DATA', async () => {
      const html = await renderViaRawHTTP(next.url, '/', tlsOpts)
      const $ = cheerio.load(html)
      expect(JSON.parse($('#__NEXT_DATA__').text()).customServer).toBe(true)
    })

    it.each(['/', '/no-query'])(
      'should handle compression for route %s',
      async (route) => {
        const response = await fetchViaRawHttp(next.url, route, {
          ...tlsOpts,
          headers: { 'accept-encoding': 'gzip' },
        })
        expect(response.headers.get('Content-Encoding')).toBe('gzip')
      }
    )

    it('should read the expected url protocol in middleware', async () => {
      const path = '/middleware-augmented'
      const response = await fetchViaRawHttp(next.url, path, tlsOpts)
      const port = new URL(next.url).port
      expect(response.headers.get('x-original-url')).toBe(
        `${useHttps === 'true' ? 'https' : 'http'}://localhost:${port}${path}`
      )
    })
  })

  if (useHttps === 'false') {
    // These tests start a custom Next.js server (server.js),
    // which is not supported in deploy mode.
    // @force-gate !deploy
    // @force-gate dev
    describe('HMR with custom server', () => {
      const { next } = nextTestSetup({
        files: __dirname,
        startCommand: 'node server.js',
        serverReadyPattern: /- Local:/,
        env: { USE_HTTPS: useHttps, NODE_ENV: sharedNodeEnv },
        dependencies: sharedDeps,
        disableAutoSkewProtection: true,
      })

      it('Should support HMR when rendering with /index pathname', async () => {
        const browser = await next.browser('/test-index-hmr')
        const text = await browser.elementByCss('#go-asset').text()
        const logs = await browser.log()
        expect(text).toBe('Asset')

        expect(
          logs.some((log) =>
            log.message.includes(
              'ReactDOM.hydrate is no longer supported in React 18'
            )
          )
        ).toBe(false)

        const originalContent = await next.readFile('pages/index.js')
        await next.patchFile(
          'pages/index.js',
          originalContent.replace('Asset', 'Asset!!')
        )

        try {
          await retry(async () => {
            expect(await browser.elementByCss('#go-asset').text()).toMatch(
              /Asset!!/
            )
          })
        } finally {
          await next.patchFile('pages/index.js', originalContent)
        }
      })
    })
  }
})
