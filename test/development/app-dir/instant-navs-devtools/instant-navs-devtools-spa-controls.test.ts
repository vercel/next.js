import type { Playwright } from 'e2e-utils'
import { retry } from 'next-test-utils'
import {
  setupInstantNavPanelTests,
  waitForPanelRouterTransition,
  waitForInstantModeCookie,
  waitForInstantModeCookieAbsent,
  clickStartCapturing,
  clickResume,
  clickLink,
  closePanelViaHeader,
  waitForAppHydration,
  openInstantNavPanel,
  reopenInstantNavPanelFromMenu,
  expectIdlePanel,
  expectPendingPanel,
  expectSpaPanel,
  expectTargetPageSpaShell,
  expectTargetPageRendered,
} from './instant-navs-devtools.util'

describe('instant-nav-panel', () => {
  const { openHomeWithTargetPageWarmup } = setupInstantNavPanelTests({
    warmTargetPage: true,
  })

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
