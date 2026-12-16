import { nextTestSetup } from 'e2e-utils'
import type * as Playwright from 'playwright'
import { createRouterAct } from 'router-act'
import { retry } from 'next-test-utils'

// @force-gate prefetching
// @force-gate useOffline
describe('useOffline', () => {
  const { next } = nextTestSetup({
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

  it('checks connectivity immediately when the tab becomes visible', async () => {
    let page: Playwright.Page
    const browser = await next.browser('/', {
      beforePageLoad(p: Playwright.Page) {
        page = p
      },
    })

    expect(await browser.elementById('offline-status').text()).toBe('online')

    // Block requests with a route instead of setOffline(), so restoring
    // connectivity doesn't fire the `online` event, which triggers its own check.
    let failedChecks = 0
    await page!.route('**/*', (route) => {
      if (route.request().method() === 'HEAD') {
        failedChecks++
      }
      return route.abort()
    })

    await browser
      .elementByCss('input[data-link-accordion="/destination"]')
      .click()
    await browser.elementByCss('a[href="/destination"]').click()

    // After the fourth failed check, the next one is a full 3s away.
    await retry(async () => {
      expect(failedChecks).toBeGreaterThanOrEqual(4)
    }, 15_000)
    expect(await browser.elementById('offline-status').text()).toBe('offline')

    // Repeated events must share one in-flight check, or each one would leave
    // behind its own polling loop. Retried in case a check is already running.
    await retry(async () => {
      const checks = await page!.evaluate(() => {
        const originalFetch = window.fetch
        let count = 0
        window.fetch = (...args) => {
          count++
          return originalFetch(...args)
        }
        for (let i = 0; i < 20; i++) {
          document.dispatchEvent(new Event('visibilitychange'))
        }
        window.fetch = originalFetch
        return count
      })
      expect(checks).toBe(1)
    })

    await page!.unroute('**/*')

    // Shorter than the pending backoff, so only an immediate check can pass.
    await retry(
      async () => {
        await page!.evaluate(() =>
          document.dispatchEvent(new Event('visibilitychange'))
        )
        expect(await browser.elementById('offline-status').text()).toBe(
          'online'
        )
      },
      1500,
      100
    )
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
})
