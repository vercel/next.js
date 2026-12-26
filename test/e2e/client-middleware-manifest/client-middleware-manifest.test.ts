import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import { join } from 'path'

const CLIENT_MIDDLEWARE_MANIFEST = '_clientMiddlewareManifest.js'

describe('client middleware manifest', () => {
  describe('without middleware', () => {
    const { next, isNextDev, isTurbopack } = nextTestSetup({
      files: join(__dirname, 'no-middleware'),
    })

    it('should not reference the client middleware manifest', async () => {
      const $ = await next.render$('/')
      const scripts = $('script[src]')
        .toArray()
        .map((el) => $(el).attr('src'))
        .filter((src) => src?.includes(CLIENT_MIDDLEWARE_MANIFEST))

      // Turbopack dev still references the file; the dev client loads the
      // matchers from `_devMiddlewareManifest.json` instead.
      expect(scripts).toHaveLength(isNextDev && isTurbopack ? 1 : 0)

      if (!isNextDev) {
        const buildId = JSON.parse($('#__NEXT_DATA__').text()).buildId
        const res = await next.fetch(
          `/_next/static/${buildId}/${CLIENT_MIDDLEWARE_MANIFEST}`
        )
        expect(res.status).toBe(404)
      }
    })

    it('should navigate on the client', async () => {
      const browser = await next.browser('/')
      await browser.eval('window.beforeNav = 1')
      await browser.elementByCss('#to-about').click()

      await retry(async () => {
        expect(await browser.elementByCss('#about').text()).toBe('about')
      })
      // A hard navigation would reset the window.
      expect(await browser.eval('window.beforeNav')).toBe(1)
    })
  })

  describe('with proxy', () => {
    const { next, isNextDev, isTurbopack } = nextTestSetup({
      files: join(__dirname, 'with-proxy'),
    })

    it('should reference the client middleware manifest with Turbopack', async () => {
      const $ = await next.render$('/')
      const scripts = $('script[src]')
        .toArray()
        .map((el) => $(el).attr('src'))
        .filter((src) => src?.includes(CLIENT_MIDDLEWARE_MANIFEST))

      // webpack inlines the matchers into the client bundle instead.
      expect(scripts).toHaveLength(isTurbopack ? 1 : 0)

      if (!isNextDev && isTurbopack) {
        const res = await next.fetch(scripts[0]!)
        expect(res.status).toBe(200)
        expect(await res.text()).toContain('/rewrite-me')
      }
    })

    it('should apply the proxy rewrite on client navigation', async () => {
      const browser = await next.browser('/')
      await browser.eval('window.beforeNav = 1')
      await browser.elementByCss('#to-rewrite-me').click()

      await retry(async () => {
        expect(await browser.elementByCss('#rewritten').text()).toBe(
          'rewritten'
        )
      })
      expect(await browser.eval('window.location.pathname')).toBe('/rewrite-me')
      // A hard navigation would reset the window.
      expect(await browser.eval('window.beforeNav')).toBe(1)
    })
  })
})
