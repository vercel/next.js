import type { Playwright } from 'e2e-utils'
import { retry, toggleDevToolsIndicatorPopover } from 'next-test-utils'
import {
  setupInstantNavPanelTests,
  waitForPanelRouterTransition,
  waitForInstantModeCookie,
  clearInstantModeCookie,
  waitForInstantModeCookieAbsent,
  clickStartCapturing,
  clickLink,
  getInstantNavPanel,
  getInstantNavPanelText,
  closePanelViaHeader,
  waitForAppHydration,
  openInstantNavPanel,
  isInstantNavPanelMounted,
  expectPendingPanel,
  expectMpaPanel,
  expectSpaPanel,
  expectTargetPageMpaShell,
  expectTargetPageSpaShell,
  expectTargetPageRendered,
  expectPostLoadingAt,
} from './instant-navs-devtools.util'

describe('instant-nav-panel', () => {
  const { next, openHomeWithTargetPageWarmup } = setupInstantNavPanelTests()

  async function triggerAppError(browser: Playwright) {
    await browser.eval(() => {
      document
        .querySelector<HTMLButtonElement>('[data-testid="trigger-error"]')!
        .click()
    })
  }

  async function waitForErrorToast(browser: Playwright) {
    await retry(async () => {
      const hasToast = await browser.eval(() => {
        const portal = document.querySelector('nextjs-portal')
        const root = portal?.shadowRoot ?? document
        return Boolean(root.querySelector('[data-issues-open]'))
      })
      expect(hasToast).toBe(true)
    })
  }

  async function clickErrorToast(browser: Playwright) {
    await browser.elementByCss('[data-issues-open]').click()
  }

  async function isErrorOverlayOpen(browser: Playwright): Promise<boolean> {
    // The overlay can linger in the DOM (hidden via React Activity) after
    // closing, so key on data-rendered="true" rather than mere presence.
    return browser.eval(() => {
      const portal = document.querySelector('nextjs-portal')
      const root = portal?.shadowRoot ?? document
      return Boolean(
        root.querySelector('[data-nextjs-dialog-overlay][data-rendered="true"]')
      )
    })
  }

  async function readInstantPanelZIndex(
    browser: Playwright
  ): Promise<number | null> {
    return browser.eval(() => {
      const portal = document.querySelector('nextjs-portal')
      const root = portal?.shadowRoot
      const el = root?.querySelector('.dynamic-panel-container')
      return el ? Number(getComputedStyle(el).zIndex) : null
    })
  }

  async function expectPostRenderedAt(pathname: string, browser: Playwright) {
    await retry(async () => {
      expect(new URL(await browser.url()).pathname).toBe(pathname)
      expect(await browser.elementByCss('[data-testid="post"]').text()).toBe(
        `Post ${pathname.split('/').pop()}`
      )
    })
  }

  describe('transitions between capture types', () => {
    it('should keep the panel in MPA state after capture -> reload and then update to SPA state after client navigation', async () => {
      const browser = await openHomeWithTargetPageWarmup()

      await openInstantNavPanel(browser)
      await clickStartCapturing(browser)
      await browser.refresh()
      await browser.waitForElementByCss('[data-testid="home-title"]')
      await waitForAppHydration(browser)
      await getInstantNavPanel(browser)
      await expectMpaPanel(browser)

      await clickLink(browser, '/target-page/my-post?search=foo')
      await expectSpaPanel(browser)
      await expectTargetPageSpaShell(browser)
    })

    it('should avoid showing stale SPA state when reloading from a captured SPA state into captured MPA state', async () => {
      const browser = await openHomeWithTargetPageWarmup()

      await openInstantNavPanel(browser)
      await clickStartCapturing(browser)
      await clickLink(browser, '/target-page/my-post?search=foo')
      await expectSpaPanel(browser)

      // The SPA capture (cookie -> spa) is recorded as soon as the prefetch
      // resolves, which can be before the navigation commits the new URL. Wait
      // for the URL to actually change to the target route before reloading,
      // otherwise browser.refresh() reloads the previous page (home) and we
      // capture an MPA load of the wrong route.
      await retry(async () => {
        expect(await browser.url()).toContain('/target-page/my-post')
      }, 10000)

      await browser.refresh()
      await getInstantNavPanel(browser)

      const initialPanelText = await getInstantNavPanelText(browser)
      expect(initialPanelText).toContain('Page load')
      expect(initialPanelText).not.toContain('Client nav')

      await expectMpaPanel(browser)
      await expectTargetPageMpaShell(browser)
    })
  })

  describe('history traversals', () => {
    it('re-arms the capture when navigating back from a captured SPA navigation', async () => {
      const browser = await openHomeWithTargetPageWarmup()

      await openInstantNavPanel(browser)
      await clickStartCapturing(browser)
      await clickLink(browser, '/target-page/my-post?search=foo')
      await expectSpaPanel(browser)
      await expectTargetPageSpaShell(browser)

      // The SPA capture is recorded as soon as the prefetch resolves, which
      // can be before the navigation commits the new URL. Wait for the URL to
      // change before traversing so back() returns to home.
      await retry(async () => {
        expect(await browser.url()).toContain('/target-page/my-post')
      }, 10000)

      await browser.back()

      // The traversal restores home with its real content.
      await browser.waitForElementByCss('[data-testid="home-title"]')
      await retry(async () => {
        expect(await browser.url()).not.toContain('/target-page')
      })

      // The capture no longer corresponds to what's on screen, so the panel
      // returns to awaiting the next navigation, with the cookie still set.
      await expectPendingPanel(browser)
      await waitForInstantModeCookie(browser)

      // The next navigation is captured again. (The revisited route renders
      // from the navigation cache rather than showing the shell — same as a
      // recapture after Resume.)
      await clickLink(browser, '/target-page/my-post?search=foo')
      await expectSpaPanel(browser)
    })

    it('shows real content on forward after back while awaiting navigation', async () => {
      const browser = await openHomeWithTargetPageWarmup()

      await openInstantNavPanel(browser)
      await clickStartCapturing(browser)
      await clickLink(browser, '/target-page/my-post?search=foo')
      await expectSpaPanel(browser)
      await expectTargetPageSpaShell(browser)
      await retry(async () => {
        expect(await browser.url()).toContain('/target-page/my-post')
      }, 10000)

      await browser.back()
      await browser.waitForElementByCss('[data-testid="home-title"]')
      await expectPendingPanel(browser)

      // The re-arm released the captured scope, so the target page's dynamic
      // data finished streaming in. Forward restores it with real content and
      // does not start a new capture.
      await browser.forward()
      await expectTargetPageRendered(browser)
      await expectPendingPanel(browser)
    })

    it('returns the panel to pending when navigating back after repeated captured navigations', async () => {
      const browser = await next.browser('/post/1')
      await clearInstantModeCookie(browser)
      await browser.waitForElementByCss('[data-testid="post"]')
      await waitForAppHydration(browser)

      await openInstantNavPanel(browser)
      await clickStartCapturing(browser)
      await expectPendingPanel(browser)

      // Two captured navigations in a row. The second navigation takes over
      // the capture, releasing the first navigation's withheld data.
      await clickLink(browser, '/post/2')
      await expectSpaPanel(browser)
      await expectPostLoadingAt('/post/2', browser)

      await clickLink(browser, '/post/1')
      await expectPostLoadingAt('/post/1', browser)

      // Traversals are not captured, so going back resets the panel to
      // awaiting the next navigation, with the cookie still set. The revisited
      // page shows real content — its data was released when the second
      // navigation took over the capture.
      await browser.back()
      await expectPostRenderedAt('/post/2', browser)
      await expectPendingPanel(browser)
      await waitForInstantModeCookie(browser)

      // The traversal also released the current capture's withheld data, so
      // forward restores real content too and does not start a new capture.
      await browser.forward()
      await expectPostRenderedAt('/post/1', browser)
      await expectPendingPanel(browser)
    })

    it('captures a page load when reloading after back', async () => {
      const browser = await openHomeWithTargetPageWarmup()

      await openInstantNavPanel(browser)
      await clickStartCapturing(browser)
      await clickLink(browser, '/target-page/my-post?search=foo')
      await expectSpaPanel(browser)
      await retry(async () => {
        expect(await browser.url()).toContain('/target-page/my-post')
      }, 10000)

      await browser.back()
      await browser.waitForElementByCss('[data-testid="home-title"]')
      await expectPendingPanel(browser)

      await browser.refresh()
      await getInstantNavPanel(browser)
      await expectMpaPanel(browser)
    })
  })

  describe('capture lifecycle', () => {
    it('ends the capture when opening the menu via the logo', async () => {
      const browser = await next.browser('/')
      await clearInstantModeCookie(browser)
      await browser.waitForElementByCss('[data-testid="home-title"]')
      await waitForAppHydration(browser)

      await openInstantNavPanel(browser)
      await clickStartCapturing(browser)
      await expectPendingPanel(browser)

      // Click the logo: opening the menu switches away from the instant panel,
      // which ends the capture.
      await toggleDevToolsIndicatorPopover(browser)
      await waitForPanelRouterTransition()

      // Leaving the panel for the menu releases the capture cookie.
      await waitForInstantModeCookieAbsent(browser)
    })

    it('ends the capture when pressing Escape (no error overlay open)', async () => {
      const browser = await next.browser('/')
      await clearInstantModeCookie(browser)
      await browser.waitForElementByCss('[data-testid="home-title"]')
      await waitForAppHydration(browser)

      await openInstantNavPanel(browser)
      await clickStartCapturing(browser)
      await expectPendingPanel(browser)

      await browser.keydown('Escape')
      await browser.keyup('Escape')

      await waitForPanelRouterTransition()
      await waitForInstantModeCookieAbsent(browser)
    })

    it('ends the capture when pressing the X close button', async () => {
      const browser = await next.browser('/')
      await clearInstantModeCookie(browser)
      await browser.waitForElementByCss('[data-testid="home-title"]')
      await waitForAppHydration(browser)

      await openInstantNavPanel(browser)
      await clickStartCapturing(browser)
      await expectPendingPanel(browser)

      await closePanelViaHeader(browser)

      await waitForPanelRouterTransition()
      await waitForInstantModeCookieAbsent(browser)
    })

    it('keeps the capture and panel mounted when opening the error overlay', async () => {
      const browser = await next.browser('/')
      await clearInstantModeCookie(browser)
      await browser.waitForElementByCss('[data-testid="home-title"]')
      await waitForAppHydration(browser)

      await openInstantNavPanel(browser)
      await clickStartCapturing(browser)
      await expectPendingPanel(browser)

      await triggerAppError(browser)
      await waitForErrorToast(browser)
      await clickErrorToast(browser)
      await retry(async () => {
        expect(await isErrorOverlayOpen(browser)).toBe(true)
      })

      // Capture survives and the panel stays mounted behind the overlay.
      await waitForInstantModeCookie(browser)
      expect(await isInstantNavPanelMounted(browser)).toBe(true)

      await clearInstantModeCookie(browser)
    })

    it('keeps the instant panel behind the error overlay', async () => {
      const browser = await next.browser('/')
      await clearInstantModeCookie(browser)
      await browser.waitForElementByCss('[data-testid="home-title"]')
      await waitForAppHydration(browser)

      await openInstantNavPanel(browser)
      await clickStartCapturing(browser)
      await triggerAppError(browser)
      await waitForErrorToast(browser)
      await clickErrorToast(browser)
      await retry(async () => {
        expect(await isErrorOverlayOpen(browser)).toBe(true)
      })

      await retry(async () => {
        const z = await readInstantPanelZIndex(browser)
        expect(z).not.toBeNull()
        expect(z).toBeLessThan(2147483646)
      })

      await clearInstantModeCookie(browser)
    })

    it('closes the error overlay first on Escape and keeps the capture', async () => {
      const browser = await next.browser('/')
      await clearInstantModeCookie(browser)
      await browser.waitForElementByCss('[data-testid="home-title"]')
      await waitForAppHydration(browser)

      await openInstantNavPanel(browser)
      await clickStartCapturing(browser)
      await triggerAppError(browser)
      await waitForErrorToast(browser)
      await clickErrorToast(browser)
      await retry(async () => {
        expect(await isErrorOverlayOpen(browser)).toBe(true)
      })

      // First Escape: the overlay closes, the capture survives.
      await browser.keydown('Escape')
      await browser.keyup('Escape')
      await retry(async () => {
        expect(await isErrorOverlayOpen(browser)).toBe(false)
      })
      await waitForInstantModeCookie(browser)
      expect(await isInstantNavPanelMounted(browser)).toBe(true)

      // Wait for the deferred errorOverlayOpenRef clear so the next ESC releases.
      await waitForPanelRouterTransition()

      // Second Escape: now the panel close releases the capture.
      await browser.keydown('Escape')
      await browser.keyup('Escape')
      await waitForInstantModeCookieAbsent(browser)

      await clearInstantModeCookie(browser)
    })
  })
})
