import { nextTestSetup, isNextDev } from 'e2e-utils'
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
  describe('with a custom fetch polyfill', () => {
    const { next } = nextTestSetup({
      files: __dirname,
      startCommand: 'node server.js',
      serverReadyPattern: /- Local:/,
      env: {
        USE_HTTPS: useHttps,
        NODE_ENV: sharedNodeEnv,
      },
      dependencies: sharedDeps,
      disableAutoSkewProtection: true,
    })

    it('should serve internal file from render', async () => {
      const html = await renderViaRawHTTP(
        next.url,
        '/static/hello.txt',
        tlsOpts
      )
      expect(html).toMatch(/hello world/)
    })
  })

  // These tests start a custom Next.js server (server.js),
  // which is not supported in deploy mode.
  // @force-gate !deploy
  describe('legacy NextCustomServer methods', () => {
    const { next } = nextTestSetup({
      files: __dirname,
      startCommand: 'node server.js',
      serverReadyPattern: /- Local:/,
      env: { USE_HTTPS: useHttps, NODE_ENV: sharedNodeEnv },
      dependencies: sharedDeps,
      disableAutoSkewProtection: true,
    })

    it('NextCustomServer.renderToHTML', async () => {
      const rawHTML = await renderViaRawHTTP(
        next.url,
        '/legacy-methods/render-to-html?q=2',
        tlsOpts
      )
      const $ = cheerio.load(rawHTML)
      const text = $('p').text()
      expect(text).toContain('made it to dynamic dashboard')
      expect(text).toContain('query param: 1')
      await retry(async () => {
        expect(next.cliOutput).toContain(deprecatedWarning('renderToHTML'))
      })
    })

    it('NextCustomServer.render404', async () => {
      const html = await renderViaRawHTTP(
        next.url,
        '/legacy-methods/render404',
        tlsOpts
      )
      expect(html).toContain('made it to 404')
      await retry(async () => {
        expect(next.cliOutput).toContain(deprecatedWarning('render404'))
      })
    })

    it('NextCustomServer.renderError', async () => {
      const html = await renderViaRawHTTP(
        next.url,
        '/legacy-methods/render-error',
        tlsOpts
      )
      if (isNextDev) {
        expect(html).toContain('Error: kaboom')
      } else {
        expect(html).toContain('made it to 500')
      }
      await retry(async () => {
        expect(next.cliOutput).toContain(deprecatedWarning('renderError'))
      })
    })

    it('NextCustomServer.renderErrorToHTML', async () => {
      const html = await renderViaRawHTTP(
        next.url,
        '/legacy-methods/render-error-to-html',
        tlsOpts
      )
      if (isNextDev) {
        expect(html).toContain('Error: kaboom')
      } else {
        expect(html).toContain('made it to 500')
      }
      await retry(async () => {
        expect(next.cliOutput).toContain(deprecatedWarning('renderErrorToHTML'))
      })
    })

    it.each([
      ['logError', '/legacy-methods/log-error'],
      [
        'logErrorWithOriginalStack',
        '/legacy-methods/log-error-with-original-stack',
      ],
      ['revalidate', '/legacy-methods/revalidate'],
    ])('warns for NextCustomServer.%s', async (method, path) => {
      const response = await fetchViaRawHttp(next.url, path, tlsOpts)
      expect(response.status).toBe(200)
      await retry(async () => {
        expect(next.cliOutput).toContain(deprecatedWarning(method))
      })
    })
  })
})
