import type { Playwright } from 'e2e-utils'
import { retry } from 'next-test-utils'
import {
  setupInstantNavPanelTests,
  waitForInstantModeCookie,
  clearInstantModeCookie,
  clickStartCapturing,
  clickLink,
  getInstantNavPanelText,
  waitForAppHydration,
  openInstantNavPanel,
  expectPendingPanel,
  expectSpaPanel,
  expectTargetPageSpaShell,
  expectPostLoadingAt,
} from './instant-navs-devtools.util'

describe('instant-nav-panel', () => {
  const { next, openHomeWithTargetPageWarmup } = setupInstantNavPanelTests({
    warmTargetPage: true,
  })

  async function disableCookieStoreSet(browser: Playwright) {
    await browser.eval(() => {
      if (typeof cookieStore !== 'undefined') {
        const prototype = Object.getPrototypeOf(cookieStore) as {
          set: typeof cookieStore.set
        }
        prototype.set = async () => undefined
      }
    })
  }

  describe('SPA captures', () => {
    it('should show client nav state after clicking Start and navigating', async () => {
      const browser = await openHomeWithTargetPageWarmup()

      await openInstantNavPanel(browser)

      // Click Start to enter the awaiting navigation state
      await clickStartCapturing(browser)

      // Cookie should now be set
      await waitForInstantModeCookie(browser)

      // Panel should show the awaiting navigation state
      await retry(async () => {
        const text = await getInstantNavPanelText(browser)
        expect(text).toContain('Waiting for navigation')
        expect(text).toContain(
          'Click any link or refresh the page to inspect the shell.'
        )
        expect(text).toContain('Pause on navigations')
      })

      // Navigate to target page via SPA (use eval to bypass overlay pointer interception)
      await clickLink(browser, '/target-page/my-post?search=foo')

      // Panel should transition to client navigation capture state
      await expectSpaPanel(browser)

      // Clean up
      await clearInstantModeCookie(browser)
    })

    it('should capture when CookieStore writes are not reflected in document.cookie', async () => {
      const browser = await openHomeWithTargetPageWarmup()
      await disableCookieStoreSet(browser)

      await openInstantNavPanel(browser)
      await clickStartCapturing(browser)
      await expectPendingPanel(browser)

      await clickLink(browser, '/target-page/my-post?search=foo')
      await expectSpaPanel(browser)
      await expectTargetPageSpaShell(browser)

      await clearInstantModeCookie(browser)
    })

    it('should show loading skeleton during SPA navigation after clicking Start', async () => {
      const browser = await openHomeWithTargetPageWarmup()

      await openInstantNavPanel(browser)

      // Click Start to activate the navigation lock
      await clickStartCapturing(browser)

      // Navigate to target page via SPA (use eval to bypass overlay pointer interception)
      await clickLink(browser, '/target-page/my-post?search=foo')

      // Dynamic data should be suspended under the lock.
      await browser
        .locator('[data-testid="dynamic-skeleton"]')
        .waitFor({ state: 'visible' })
      expect(
        await browser.locator('[data-testid="dynamic-content"]').count()
      ).toBe(0)

      // Clean up
      await clearInstantModeCookie(browser)
    })

    it('should continue capturing loading navigations when starting on a dynamic route', async () => {
      const browser = await next.browser('/post/1')
      await clearInstantModeCookie(browser)
      await browser.waitForElementByCss('[data-testid="post"]')
      await waitForAppHydration(browser)

      await openInstantNavPanel(browser)
      await clickStartCapturing(browser)
      await expectPendingPanel(browser)

      await clickLink(browser, '/post/2')
      await expectSpaPanel(browser)
      await expectPostLoadingAt('/post/2', browser)

      await clickLink(browser, '/post/1')
      await expectPostLoadingAt('/post/1', browser)
    })

    it('should continue capturing loading navigations after starting on the home route', async () => {
      const browser = await openHomeWithTargetPageWarmup()

      await openInstantNavPanel(browser)
      await clickStartCapturing(browser)
      await expectPendingPanel(browser)

      await clickLink(browser, '/post/1')
      await expectSpaPanel(browser)
      await expectPostLoadingAt('/post/1', browser)

      await clickLink(browser, '/post/2')
      await expectPostLoadingAt('/post/2', browser)
    })
  })
})
