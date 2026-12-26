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

  it('rechecks connectivity immediately when tab becomes visible', async () => {
    let page: Playwright.Page
    let failHeadRequests = true
    let headRequestCount = 0

    const browser = await next.browser('/', {
      async beforePageLoad(p: Playwright.Page) {
        page = p
        await p.route('**/*', async (route) => {
          const request = route.request()
          if (
            request.method() === 'HEAD' &&
            request.headers()['rsc'] === '1'
          ) {
            headRequestCount++
            if (failHeadRequests) {
              await route.abort('internetdisconnected')
              return
            }
          }
          await route.continue()
        })
      },
    })

    expect(await browser.elementById('offline-status').text()).toBe('online')

    // Trigger offline state while HEAD connectivity checks fail.
    await page!.evaluate(() => {
      window.dispatchEvent(new Event('offline'))
    })

    // Wait until offline is reflected and the polling loop has entered backoff.
    await retry(async () => {
      expect(await browser.elementById('offline-status').text()).toBe('offline')
      expect(headRequestCount).toBeGreaterThanOrEqual(3)
    })

    // Simulate the tab being hidden while connectivity recovers (without
    // firing the browser's native `online` event).
    await page!.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'hidden',
      })
      document.dispatchEvent(new Event('visibilitychange'))
    })

    // Offline UI state resets while the tab is hidden to avoid stale toast
    // flashes on return.
    await retry(async () => {
      expect(await browser.elementById('offline-status').text()).toBe('online')
    })

    const countBeforeVisible = headRequestCount
    failHeadRequests = false

    // Return to visible and fire duplicate visibilitychange events to verify
    // only one in-flight HEAD check is issued and offline does not flash back.
    await page!.evaluate(() => {
      Object.defineProperty(document, 'visibilityState', {
        configurable: true,
        get: () => 'visible',
      })
      document.dispatchEvent(new Event('visibilitychange'))
      document.dispatchEvent(new Event('visibilitychange'))
    })

    await retry(async () => {
      expect(headRequestCount - countBeforeVisible).toBe(1)
    })

    expect(await browser.elementById('offline-status').text()).toBe('online')
  })

  it('does not flash offline when the initial connectivity check succeeds', async () => {
    let page: Playwright.Page
    let headRequestCount = 0

    const browser = await next.browser('/', {
      async beforePageLoad(p: Playwright.Page) {
        page = p
        await p.route('**/*', async (route) => {
          const request = route.request()
          if (
            request.method() === 'HEAD' &&
            request.headers()['rsc'] === '1'
          ) {
            headRequestCount++
          }
          await route.continue()
        })
      },
    })

    expect(await browser.elementById('offline-status').text()).toBe('online')

    await page!.evaluate(() => {
      window.dispatchEvent(new Event('offline'))
    })

    await retry(async () => {
      expect(headRequestCount).toBeGreaterThanOrEqual(1)
    })

    expect(await browser.elementById('offline-status').text()).toBe('online')
  })
})
