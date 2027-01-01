import http from 'node:http'
import type { AddressInfo } from 'node:net'
import { nextTestSetup } from 'e2e-utils'
import type * as Playwright from 'playwright'
import { createRouterAct } from 'router-act'
import { retry } from 'next-test-utils'

// @force-gate prefetching
// @force-gate useOffline
describe('useOffline', () => {
  const { next, isNextDeploy } = nextTestSetup({
    files: __dirname,
  })

  // Uses Playwright's built-in network emulation, which fires the browser's
  // native offline/online events and blocks all requests at the network layer.
  async function goOffline(page: Playwright.Page) {
    await page.context().setOffline(true)
  }

  async function goOnline(page: Playwright.Page) {
    await page.context().setOffline(false)
  }

  it('retries navigation after connectivity is restored', async () => {
    let act: ReturnType<typeof createRouterAct>
    let page: Playwright.Page
    const browser = await next.browser('/', {
      beforePageLoad(p: Playwright.Page) {
        page = p
        act = createRouterAct(p)
      },
    })

    // Verify we're on the home page and online
    expect(await browser.elementById('home').text()).toContain('Home')
    expect(await browser.elementById('offline-status').text()).toBe('online')

    // Prefetch the destination link
    await act(async () => {
      const toggle = await browser.elementByCss(
        'input[data-link-accordion="/destination"]'
      )
      await toggle.click()
    })

    // Go offline, then click the link. The prefetched static shell should
    // render immediately (from the cache), but the dynamic content behind
    // the Suspense boundary won't load.
    await goOffline(page!)

    const link = await browser.elementByCss('a[href="/destination"]')
    await link.click()

    // The destination page's static shell renders from the prefetch cache.
    await retry(async () => {
      expect(await browser.elementById('destination-content').text()).toContain(
        'Destination page'
      )
    })

    // The Suspense fallback is visible and shows the offline indicator.
    expect(await browser.elementById('destination-loading').text()).toContain(
      'Waiting for data...'
    )
    // useOffline() returns true in both the layout and the Suspense fallback.
    expect(await browser.elementById('offline-status').text()).toBe('offline')
    expect(await browser.elementById('destination-loading').text()).toContain(
      'offline'
    )

    // The dynamic content hasn't loaded yet.
    expect(await browser.hasElementByCssSelector('#destination-dynamic')).toBe(
      false
    )

    // Restore connectivity. The dynamic content should stream in.
    await goOnline(page!)

    await retry(async () => {
      expect(await browser.elementById('destination-dynamic').text()).toBe(
        'Dynamic data loaded'
      )
    })

    // useOffline() should return false after reconnection
    expect(await browser.elementById('offline-status').text()).toBe('online')
  })

  it('shows offline indicator even without prefetch data', async () => {
    let page: Playwright.Page
    const browser = await next.browser('/', {
      beforePageLoad(p: Playwright.Page) {
        page = p
      },
    })

    expect(await browser.elementById('home').text()).toContain('Home')
    expect(await browser.elementById('offline-status').text()).toBe('online')

    // Go offline BEFORE revealing the link — no prefetch will happen.
    await goOffline(page!)

    // Reveal the link and click it. Both the prefetch and the navigation
    // fetch will fail since we're offline.
    const toggle = await browser.elementByCss(
      'input[data-link-accordion="/destination"]'
    )
    await toggle.click()
    const link = await browser.elementByCss('a[href="/destination"]')
    await link.click()

    // The optimistic update should still surface the offline state even
    // though the navigation is stuck in a pending transition with no
    // cached data at all.
    await retry(async () => {
      expect(await browser.elementById('offline-status').text()).toBe('offline')
    })
    expect(await browser.hasElementByCssSelector('#destination-content')).toBe(
      false
    )
    expect(await browser.elementById('home').text()).toContain('Home')

    // Restore connectivity. Navigation should complete.
    await goOnline(page!)

    await retry(async () => {
      expect(await browser.elementById('destination-dynamic').text()).toBe(
        'Dynamic data loaded'
      )
    })
    expect(await browser.elementById('offline-status').text()).toBe('online')
  })

  it('updates offline indicator immediately on disconnect', async () => {
    let page: Playwright.Page
    const browser = await next.browser('/', {
      beforePageLoad(p: Playwright.Page) {
        page = p
      },
    })

    expect(await browser.elementById('offline-status').text()).toBe('online')

    // Disconnect without performing any navigation. The offline event
    // should flip useOffline() to true immediately.
    await goOffline(page!)

    await retry(async () => {
      expect(await browser.elementById('offline-status').text()).toBe('offline')
    })

    // Reconnect. The online event triggers a connectivity check, and
    // useOffline() should flip back to false.
    await goOnline(page!)

    await retry(async () => {
      expect(await browser.elementById('offline-status').text()).toBe('online')
    })
  })

  if (!isNextDeploy) {
    it('falls back to MPA navigation when a cross-origin redirect fails CORS while online', async () => {
      const server = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html' })
        res.end(
          '<html><body><div id="external-target">External</div></body></html>'
        )
      })
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve)
      )
      const { port } = server.address() as AddressInfo
      const targetUrl = `http://127.0.0.1:${port}/external`

      try {
        let page: Playwright.Page
        const rscRequests: string[] = []
        const headProbes: string[] = []
        const browser = await next.browser(
          `/failing-fetches?to=${encodeURIComponent(targetUrl)}`,
          {
            beforePageLoad(p: Playwright.Page) {
              page = p
              p.on('request', (req) => {
                if (req.method() === 'HEAD' && req.redirectedFrom() === null) {
                  headProbes.push(req.url())
                } else if (req.url().includes('/redirect-external')) {
                  rscRequests.push(req.url())
                }
              })
            },
          }
        )

        const link = await browser.elementById('cors-link')
        await link.click()

        await retry(async () => {
          expect(await page!.url()).toBe(targetUrl)
        })
        expect(await browser.elementById('external-target').text()).toBe(
          'External'
        )
        // Must stop after bounded probe/retry rather than looping forever.
        expect(headProbes.length).toBeLessThanOrEqual(2)
        expect(rscRequests.length).toBeLessThanOrEqual(4)
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    })

    it('does not loop prefetching a cross-origin redirect that fails CORS while online', async () => {
      const server = http.createServer((_req, res) => {
        res.writeHead(200, { 'Content-Type': 'text/html' })
        res.end(
          '<html><body><div id="external-target">External</div></body></html>'
        )
      })
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve)
      )
      const { port } = server.address() as AddressInfo
      const targetUrl = `http://127.0.0.1:${port}/external-prefetch`

      try {
        let page: Playwright.Page
        const prefetchRequests: string[] = []
        const headProbes: string[] = []
        const browser = await next.browser(
          `/failing-fetches?to=${encodeURIComponent(targetUrl)}`,
          {
            beforePageLoad(p: Playwright.Page) {
              page = p
              p.on('request', (req) => {
                if (req.method() === 'HEAD' && req.redirectedFrom() === null) {
                  headProbes.push(req.url())
                } else if (
                  req.url().includes('/redirect-external?to=') &&
                  req.headers()['next-router-prefetch']
                ) {
                  prefetchRequests.push(req.url())
                }
              })
            },
          }
        )

        const toggle = await browser.elementByCss('input[data-link-accordion]')
        await toggle.click()

        // Wait for the prefetch rejection to settle back to online.
        await retry(async () => {
          expect(prefetchRequests.length).toBeGreaterThanOrEqual(1)
          expect(await browser.elementById('offline-status').text()).toBe(
            'online'
          )
        })
        expect(prefetchRequests.length).toBe(1)
        expect(headProbes.length).toBe(1)

        // Clicking the revealed link should still navigate cleanly.
        const revealedLink = await browser.elementByCss(
          'a[href^="/redirect-external?to="]:not(#cors-link)'
        )
        await revealedLink.click()

        await retry(async () => {
          expect(await page!.url()).toBe(targetUrl)
        })
        expect(prefetchRequests.length).toBe(1)
        expect(headProbes.length).toBeLessThanOrEqual(3)
      } finally {
        await new Promise<void>((resolve) => server.close(() => resolve()))
      }
    })
  }

  it('falls back to MPA navigation without retrying when response has no body (204)', async () => {
    const documentRequests: string[] = []
    const headRequests: string[] = []
    const rscRequests: string[] = []
    const browser = await next.browser('/failing-fetches', {
      beforePageLoad(p: Playwright.Page) {
        p.on('request', (req) => {
          if (req.method() === 'HEAD') {
            headRequests.push(req.url())
          } else if (req.url().includes('/no-content')) {
            if (req.resourceType() === 'document') {
              documentRequests.push(req.url())
            } else {
              rscRequests.push(req.url())
            }
          }
        })
      },
    })

    const link = await browser.elementById('no-content-link')
    await link.click()

    await retry(async () => {
      expect(documentRequests.length).toBe(1)
    })
    expect(rscRequests.length).toBe(1)
    expect(headRequests.length).toBe(0)
    expect(await browser.elementById('offline-status').text()).toBe('online')
  })

  it('falls back to MPA navigation when RSC response cannot be decoded while online', async () => {
    let page: Playwright.Page
    const headProbes: string[] = []
    const invalidFlightRequests: string[] = []
    const browser = await next.browser('/failing-fetches', {
      beforePageLoad(p: Playwright.Page) {
        page = p
        p.on('request', (req) => {
          if (req.method() === 'HEAD' && req.redirectedFrom() === null) {
            headProbes.push(req.url())
          } else if (req.url().includes('/invalid-flight')) {
            invalidFlightRequests.push(req.url())
          }
        })
      },
    })

    const link = await browser.elementById('invalid-flight-link')
    await link.click()

    await retry(async () => {
      expect(await page!.url()).toContain('/invalid-flight')
    })
    expect(headProbes.length).toBeLessThanOrEqual(2)
    expect(invalidFlightRequests.length).toBeLessThanOrEqual(3)
  })

  it('stops retrying a Server Action that fails while server is reachable', async () => {
    const actionPosts: string[] = []
    const headProbes: string[] = []
    const browser = await next.browser('/failing-fetches', {
      beforePageLoad(p: Playwright.Page) {
        p.on('request', (req) => {
          if (req.method() === 'HEAD' && req.redirectedFrom() === null) {
            headProbes.push(req.url())
          }
        })
        p.route('**/failing-fetches', async (route) => {
          const req = route.request()
          if (req.method() === 'POST' && req.headers()['next-action']) {
            actionPosts.push(req.url())
            await route.abort('failed')
            return
          }
          await route.continue()
        })
      },
    })

    const btn = await browser.elementById('blocked-action')
    await btn.click()

    await retry(async () => {
      expect(await browser.elementById('action-status').text()).toBe('error')
    })
    expect(actionPosts.length).toBeLessThanOrEqual(2)
    expect(headProbes.length).toBeLessThanOrEqual(2)
    expect(await browser.elementById('offline-status').text()).toBe('online')
  })
})
