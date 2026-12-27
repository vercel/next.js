import { retry } from 'next-test-utils'
import {
  setupInstantNavPanelTests,
  waitForPanelRouterTransition,
  waitForInstantModeCookie,
  clearInstantModeCookie,
  waitForInstantModeCookieAbsent,
  clickStartCapturing,
  clickResume,
  getInstantNavPanel,
  getInstantNavPanelText,
  closePanelViaHeader,
  waitForAppHydration,
  isInstantNavPanelMounted,
  openInstantNavPanel,
  reopenInstantNavPanelFromMenu,
  expectIdlePanel,
  expectPendingPanel,
  expectMpaPanel,
  expectTargetPageMpaShell,
  expectTargetPageRendered,
} from './instant-navs-devtools.util'

describe('instant-nav-panel', () => {
  const { next } = setupInstantNavPanelTests()

  describe('idle state', () => {
    it('should open panel in the idle state', async () => {
      const browser = await next.browser('/')
      await clearInstantModeCookie(browser)
      await browser.waitForElementByCss('[data-testid="home-title"]')

      await openInstantNavPanel(browser)

      // Panel should show the idle helper copy and capture controls.
      await retry(async () => {
        const text = await getInstantNavPanelText(browser)
        expect(text).toContain('Pause on navigations')
        expect(text).toContain(
          'When enabled, every navigation will pause so you can inspect the loading shell before resuming.'
        )
      })

      // Cookie should NOT be set yet (only set when user starts capturing)
      const cookie = await browser.eval(() => document.cookie)
      expect(cookie).not.toContain('next-instant-navigation-testing=')

      // Clean up
      await clearInstantModeCookie(browser)
    })

    it('should not set cookie when closing panel from idle state', async () => {
      const browser = await next.browser('/')
      await clearInstantModeCookie(browser)
      await browser.waitForElementByCss('[data-testid="home-title"]')

      await openInstantNavPanel(browser)

      // Verify cookie is NOT set (panel opened without activating lock)
      const cookie = await browser.eval(() => document.cookie)
      expect(cookie).not.toContain('next-instant-navigation-testing=')

      // Close panel via X button
      await closePanelViaHeader(browser)

      // Cookie should still not be set, and no reload should happen
      await retry(async () => {
        const cookieAfter = await browser.eval(() => document.cookie)
        expect(cookieAfter).not.toContain('next-instant-navigation-testing=')
      })
    })
  })

  describe('awaiting navigation state', () => {
    it('should reset the panel and app when pressing the close button from awaiting navigation', async () => {
      const browser = await next.browser('/')
      await clearInstantModeCookie(browser)
      await browser.waitForElementByCss('[data-testid="home-title"]')

      await openInstantNavPanel(browser)
      await clickStartCapturing(browser)
      await expectPendingPanel(browser)

      // The pending text appears before the panel finishes expanding. Its
      // header can move out from under the pointer during the click.
      await browser
        .locator('.instant-nav-content-container')
        .evaluate(async (el) => {
          await Promise.all(
            el.getAnimations().map((animation) => animation.finished)
          )
        })
      await closePanelViaHeader(browser)
      await waitForInstantModeCookieAbsent(browser)
      await browser.locator('.instant-nav-panel').waitFor({ state: 'detached' })
      await browser.waitForElementByCss('[data-testid="home-title"]')
      await waitForAppHydration(browser)

      await reopenInstantNavPanelFromMenu(browser)
      await expectIdlePanel(browser)
    })
  })

  describe('MPA captures', () => {
    it('should keep the paused banner readable with an explicit light or dark theme', async () => {
      const browser = await next.browser('/target-page/my-post?search=foo')
      await clearInstantModeCookie(browser)
      await openInstantNavPanel(browser)
      await clickStartCapturing(browser)
      await browser.refresh()
      await expectMpaPanel(browser)

      for (const theme of ['dark', 'light']) {
        const colors = await browser.eval((theme) => {
          const portal = document.querySelector('nextjs-portal')!
          portal.classList.remove('dark', 'light')
          portal.classList.add(theme)
          const banner = portal.shadowRoot!.querySelector(
            '.instant-nav-debugger-paused'
          )!
          const button = banner.querySelector('button')!
          return {
            text: getComputedStyle(banner).color,
            background: getComputedStyle(banner).backgroundColor,
            buttonText: getComputedStyle(button).color,
            buttonBackground: getComputedStyle(button).backgroundColor,
          }
        }, theme)
        function luminance(color: string) {
          const [red, green, blue] = color.match(/\d+/g)!.map((channel) => {
            const value = Number(channel) / 255
            return value <= 0.04045
              ? value / 12.92
              : ((value + 0.055) / 1.055) ** 2.4
          })
          return 0.2126 * red + 0.7152 * green + 0.0722 * blue
        }
        function contrast(foreground: string, background: string) {
          const values = [luminance(foreground), luminance(background)].sort(
            (a, b) => b - a
          )
          return (values[0] + 0.05) / (values[1] + 0.05)
        }
        expect(contrast(colors.text, colors.background)).toBeGreaterThanOrEqual(
          4.5
        )
        expect(
          contrast(colors.buttonText, colors.buttonBackground)
        ).toBeGreaterThanOrEqual(4.5)
      }
      await clearInstantModeCookie(browser)
    })

    it('should show page load state after clicking Start and refreshing', async () => {
      const browser = await next.browser('/target-page/my-post?search=foo')
      await clearInstantModeCookie(browser)

      await openInstantNavPanel(browser)

      await clickStartCapturing(browser)
      await browser.refresh()
      await getInstantNavPanel(browser)

      await expectMpaPanel(browser)
    })

    it('should auto-open panel on page load when cookie is already set', async () => {
      const browser = await next.browser('/')
      await clearInstantModeCookie(browser)
      await browser.waitForElementByCss('[data-testid="home-title"]')

      // Open the panel and click Start to set the cookie
      await openInstantNavPanel(browser)
      await clickStartCapturing(browser)

      // Reload — the cookie persists, so the panel should auto-open
      await browser.refresh()
      await browser.waitForElementByCss('[data-testid="home-title"]')

      await retry(async () => {
        await getInstantNavPanel(browser)
        const text = await getInstantNavPanelText(browser)
        expect(text).toContain('Loading shell')
        expect(text).toContain(
          "You're viewing the shell for this page's initial load."
        )
      })

      // Clean up
      await clearInstantModeCookie(browser)
    })

    it('should not open the panel when a test set the cookie', async () => {
      const browser = await next.browser('/')
      await clearInstantModeCookie(browser)
      await waitForAppHydration(browser)

      // The cookie `instant()` from `@next/playwright` sets.
      await browser.eval(() => {
        document.cookie = 'next-instant-navigation-testing=[0,"p1"]; path=/'
      })
      await browser.refresh()
      await browser.waitForElementByCss('[data-testid="home-title"]')

      // The indicator is there, so the page has its DevTools, without the panel.
      await browser.waitForElementByCss('[data-nextjs-dev-tools-button]')
      await waitForPanelRouterTransition()
      expect(await isInstantNavPanelMounted(browser)).toBe(false)

      await clearInstantModeCookie(browser)
    })

    it('should reset the panel and app when pressing the close button from captured MPA state', async () => {
      const browser = await next.browser('/target-page/my-post?search=foo')
      await clearInstantModeCookie(browser)

      await openInstantNavPanel(browser)
      await clickStartCapturing(browser)
      await browser.refresh()
      await getInstantNavPanel(browser)
      await expectMpaPanel(browser)
      await expectTargetPageMpaShell(browser)

      await closePanelViaHeader(browser)
      await waitForPanelRouterTransition()
      await waitForInstantModeCookieAbsent(browser)
      await expectTargetPageRendered(browser)

      await reopenInstantNavPanelFromMenu(browser)
      await expectIdlePanel(browser)
    })

    it('should keep params and searchParams RSC content suspended for a captured MPA page load', async () => {
      const browser = await next.browser('/target-page/my-post?search=foo')
      await clearInstantModeCookie(browser)

      await openInstantNavPanel(browser)
      await clickStartCapturing(browser)
      await browser.refresh()
      await getInstantNavPanel(browser)
      await expectMpaPanel(browser)

      await expectTargetPageMpaShell(browser)
    })

    it('should show MPA state after clicking a link that crosses root layouts', async () => {
      const browser = await next.browser('/')
      await clearInstantModeCookie(browser)
      await browser.waitForElementByCss('[data-testid="home-title"]')
      await waitForAppHydration(browser)

      await openInstantNavPanel(browser)
      await clickStartCapturing(browser)
      await expectPendingPanel(browser)
      await browser.eval(() => {
        document
          .querySelector<HTMLAnchorElement>('#link-to-mpa-target')!
          .click()
      })
      await browser.waitForElementByCss('[data-testid="mpa-target-title"]')
      await getInstantNavPanel(browser)

      await expectMpaPanel(browser)
      await browser
        .locator('[data-testid="mpa-dynamic-skeleton"]')
        .waitFor({ state: 'visible' })
      expect(
        await browser.locator('[data-testid="mpa-dynamic-content"]').count()
      ).toBe(0)
    })

    it('should restart capture and return to awaiting navigation after resuming from MPA state', async () => {
      const browser = await next.browser('/target-page/my-post?search=foo')
      await clearInstantModeCookie(browser)

      await openInstantNavPanel(browser)
      await clickStartCapturing(browser)
      await browser.refresh()
      await getInstantNavPanel(browser)
      await expectMpaPanel(browser)
      await expectTargetPageMpaShell(browser)
      await waitForAppHydration(browser)

      await clickResume(browser)
      await expectPendingPanel(browser)
      await expectTargetPageRendered(browser)
      await waitForInstantModeCookie(browser)
    })
  })
})
