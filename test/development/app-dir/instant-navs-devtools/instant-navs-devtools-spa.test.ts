import type { Playwright } from 'e2e-utils'
import { retry } from 'next-test-utils'
import {
  setupInstantNavPanelTests,
  waitForPanelRouterTransition,
  waitForInstantModeCookie,
  clearInstantModeCookie,
  waitForInstantModeCookieAbsent,
  clickStartCapturing,
  clickResume,
  clickLink,
  getInstantNavPanelText,
  closePanelViaHeader,
  waitForAppHydration,
  openInstantNavPanel,
  reopenInstantNavPanelFromMenu,
  expectIdlePanel,
  expectPendingPanel,
  expectSpaPanel,
  expectTargetPageSpaShell,
  expectTargetPageRendered,
  expectPostLoadingAt,
} from './instant-navs-devtools.util'

describe('instant-nav-panel', () => {
  const { next, openHomeWithTargetPageWarmup } = setupInstantNavPanelTests()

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

  async function expectTargetPageSpaShellWithRuntimeData(browser: Playwright) {
    await browser
      .locator('[data-testid="dynamic-skeleton"]')
      .waitFor({ state: 'visible' })
    await browser
      .locator('[data-testid="param-value"]')
      .waitFor({ state: 'visible' })
    await browser
      .locator('[data-testid="search-param-value"]')
      .waitFor({ state: 'visible' })
    expect(
      await browser.elementByCss('[data-testid="param-value"]').text()
    ).toBe('slug=my-post')
    expect(
      await browser.elementByCss('[data-testid="search-param-value"]').text()
    ).toBe('?search=foo')
    expect(
      await browser.locator('[data-testid="dynamic-content"]').count()
    ).toBe(0)
  }

  async function expectAwaitConnectionPageLoading(browser: Playwright) {
    await retry(
      async () => {
        const text = await browser.elementByCss('body').text()
        expect(text).toContain('Loading await connection page...')
      },
      30_000,
      500
    )
    expect(
      await browser.locator('[data-testid="dynamic-content"]').count()
    ).toBe(0)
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

    it('should reset the panel and app when pressing the close button from captured SPA state', async () => {
      const browser = await openHomeWithTargetPageWarmup()

      await openInstantNavPanel(browser)
      await clickStartCapturing(browser)
      await clickLink(browser, '/target-page/my-post?search=foo')
      await expectSpaPanel(browser)
      await expectTargetPageSpaShell(browser)

      await closePanelViaHeader(browser)
      await waitForPanelRouterTransition()
      await waitForInstantModeCookieAbsent(browser)
      await expectTargetPageRendered(browser)

      await reopenInstantNavPanelFromMenu(browser)
      await expectIdlePanel(browser)
    })

    it('should keep params and searchParams RSC content suspended for a captured SPA navigation', async () => {
      const browser = await openHomeWithTargetPageWarmup()

      await openInstantNavPanel(browser)
      await clickStartCapturing(browser)
      await clickLink(browser, '/target-page/my-post?search=foo')
      await expectSpaPanel(browser)

      await expectTargetPageSpaShell(browser)
    })

    it('should include runtime param and searchParam values in the captured SPA shell for a prefetch={true} link', async () => {
      const browser = await openHomeWithTargetPageWarmup()

      await openInstantNavPanel(browser)
      await clickStartCapturing(browser)
      await clickLink(
        browser,
        '/target-page/my-post?search=foo',
        'link-to-target-prefetch'
      )
      await expectSpaPanel(browser)

      await expectTargetPageSpaShellWithRuntimeData(browser)
    })

    it('works for repeat clicks to links with prefetch={true} (regression)', async () => {
      const browser = await openHomeWithTargetPageWarmup()

      // 1. Enable the Nav Inspector and click the link
      await openInstantNavPanel(browser)
      await clickStartCapturing(browser)
      await clickLink(
        browser,
        '/target-page/my-post?search=foo',
        'link-to-target-prefetch'
      )
      await expectSpaPanel(browser)

      // 2. Close the Nav Inspector and navigate home
      await closePanelViaHeader(browser)
      await waitForPanelRouterTransition()
      await waitForInstantModeCookieAbsent(browser)
      await clickLink(browser, '/')
      await browser.waitForElementByCss('[data-testid="home-title"]')
      await waitForAppHydration(browser)

      // 3. Enable the inspector and click the link again. This used to hang
      // in a pending state while firing an infinite loop of prefetch
      // requests: the previous capture's runtime-prefetch entries survive in
      // the segment cache at concrete vary paths, shadowing the entries the
      // new capture's prefetch creates at the more generic shell vary paths,
      // so every scheduler pass discarded and refetched forever.
      await reopenInstantNavPanelFromMenu(browser)
      await expectIdlePanel(browser)
      await clickStartCapturing(browser)
      await clickLink(
        browser,
        '/target-page/my-post?search=foo',
        'link-to-target-prefetch'
      )
      await expectSpaPanel(browser)
    })

    it('should restart capture and return to awaiting navigation after resuming from SPA state', async () => {
      const browser = await openHomeWithTargetPageWarmup()

      await openInstantNavPanel(browser)
      await clickStartCapturing(browser)
      await clickLink(browser, '/target-page/my-post?search=foo')
      await expectSpaPanel(browser)

      await clickResume(browser)
      await expectPendingPanel(browser)
      await expectTargetPageRendered(browser)
      await waitForInstantModeCookie(browser)
    })

    it('should resume rendering a captured await connection navigation with loading.tsx', async () => {
      const browser = await openHomeWithTargetPageWarmup()

      await openInstantNavPanel(browser)
      await clickStartCapturing(browser)
      await clickLink(browser, '/await-connection')
      await expectSpaPanel(browser)
      await expectAwaitConnectionPageLoading(browser)

      await clickResume(browser)
      await expectPendingPanel(browser)
      await expectTargetPageRendered(browser)
      await waitForInstantModeCookie(browser)
    })
  })
})
