import { nextTestSetup, type Playwright } from 'e2e-utils'
import { retry } from 'next-test-utils'
import {
  getTopScroll,
  scrollTo,
  waitForScrollToComplete,
  registerScrollRegressions,
} from '../router-autoscroll-utils'

describe('router autoscrolling on navigation', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname,
  })

  const setScrollPaddingTop = async (
    browser: Playwright,
    scrollPaddingTop: string
  ) => {
    const rule = `html { scroll-padding-top: ${scrollPaddingTop}; }`

    // Avoid mutating the root style attribute, which React owns and validates
    // during client navigations.
    await browser.eval(`
      const sheet = new CSSStyleSheet()
      sheet.replaceSync(${JSON.stringify(rule)})
      document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet]
    `)
  }

  describe('vertical scroll', () => {
    it('should scroll to top of document when navigating between to pages without layout', async () => {
      const browser = await next.browser('/0/0/100/10000/page1')

      await scrollTo(browser, { x: 0, y: 1000 })

      await browser.eval(`window.router.push("/0/0/100/10000/page2")`)
      await waitForScrollToComplete(browser, { x: 0, y: 0 })
    })

    it("should scroll to top of page when scrolling to phe top of the document wouldn't have the page in the viewport", async () => {
      const browser = await next.browser('/0/1000/100/1000/page1')

      await scrollTo(browser, { x: 0, y: 1500 })
      expect(await getTopScroll(browser)).toBe(1500)

      await browser.eval(`window.router.push("/0/1000/100/1000/page2")`)
      await waitForScrollToComplete(browser, { x: 0, y: 1000 })
    })

    it("should scroll down to the navigated page when it's below viewort", async () => {
      const browser = await next.browser('/0/1000/100/1000/page1')
      expect(await getTopScroll(browser)).toBe(0)

      await browser.eval(`window.router.push("/0/1000/100/1000/page2")`)
      await waitForScrollToComplete(browser, { x: 0, y: 1000 })
    })

    it('should not scroll when the top of the page is in the viewport', async () => {
      const browser = await next.browser('/10/1000/100/1000/page1')

      await scrollTo(browser, { x: 0, y: 800 })

      await browser.eval(`window.router.push("/10/1000/100/1000/page2")`)
      await waitForScrollToComplete(browser, { x: 0, y: 800 })
    })

    it('should not scroll to top of document if page in viewport', async () => {
      const browser = await next.browser('/10/100/100/1000/page1')

      await scrollTo(browser, { x: 0, y: 50 })

      await browser.eval(`window.router.push("/10/100/100/1000/page2")`)
      await waitForScrollToComplete(browser, { x: 0, y: 50 })
    })

    it.each(['100px', '50%'])(
      'should scroll when the page top is obscured by scroll padding (%s)',
      async (scrollPaddingTop) => {
        const browser = await next.browser('/10/100/100/1000/page1')

        await setScrollPaddingTop(browser, scrollPaddingTop)
        await scrollTo(browser, { x: 0, y: 50 })

        await browser.eval(`window.router.push("/10/100/100/1000/page2")`)
        await waitForScrollToComplete(browser, { x: 0, y: 0 })
      }
    )

    it('should maintain scroll when the page top is below the scroll padding boundary', async () => {
      const browser = await next.browser('/10/1000/100/1000/page1')

      await setScrollPaddingTop(browser, '100px')
      await scrollTo(browser, { x: 0, y: 800 })

      await browser.eval(`window.router.push("/10/1000/100/1000/page2")`)
      await waitForScrollToComplete(browser, { x: 0, y: 800 })
    })

    it('should scroll to top of document if possible while giving focus to page', async () => {
      const browser = await next.browser('/10/100/100/1000/page1')

      await scrollTo(browser, { x: 0, y: 200 })

      await browser.eval(`window.router.push("/10/100/100/1000/page2")`)
      await waitForScrollToComplete(browser, { x: 0, y: 0 })
    })

    it('should scroll to top of document with new metadata', async () => {
      const browser = await next.browser('/')

      // scroll to bottom
      await browser.eval(
        `window.scrollTo(0, ${await browser.eval('document.documentElement.scrollHeight')})`
      )
      // Just need to scroll by something
      expect(await getTopScroll(browser)).toBeGreaterThan(0)

      await browser.elementByCss('[href="/new-metadata"]').click()
      expect(
        await browser.eval('document.documentElement.scrollHeight')
      ).toBeGreaterThan(0)
      await waitForScrollToComplete(browser, { x: 0, y: 0 })
    })
  })

  describe('horizontal scroll', () => {
    it("should't scroll horizontally", async () => {
      const browser = await next.browser('/0/0/10000/10000/page1')

      await scrollTo(browser, { x: 1000, y: 1000 })

      await browser.eval(`window.router.push("/0/0/10000/10000/page2")`)
      await waitForScrollToComplete(browser, { x: 1000, y: 0 })
    })
  })

  describe('router.refresh()', () => {
    it('should not scroll when called alone', async () => {
      const browser = await next.browser('/10/10000/100/1000/page1')

      await scrollTo(browser, { x: 0, y: 12000 })

      await browser.eval(`window.router.refresh()`)
      await waitForScrollToComplete(browser, { x: 0, y: 12000 })
    })

    it('should not stop router.push() from scrolling', async () => {
      const browser = await next.browser('/10/10000/100/1000/page1')

      await scrollTo(browser, { x: 0, y: 12000 })

      await browser.eval(`
      window.React.startTransition(() => {
        window.router.push('/10/10000/100/1000/page2')
        window.router.refresh()
      })
    `)
      await waitForScrollToComplete(browser, { x: 0, y: 10000 })
      browser.close()
    })

    // Test hot reloading only in development
    ;(isNextDev ? it : it.skip)(
      'should not scroll the page when we hot reload',
      async () => {
        const browser = await next.browser('/10/10000/100/1000/page1')

        await scrollTo(browser, { x: 0, y: 12000 })

        const pagePath =
          'app/[layoutPaddingWidth]/[layoutPaddingHeight]/[pageWidth]/[pageHeight]/[param]/page.tsx'

        await browser.eval(`window.router.refresh()`)
        let originalContent: string
        await next.patchFile(pagePath, (content) => {
          originalContent = content
          return (
            content +
            `
      // Add this meaningless comment to force refresh
      `
          )
        })
        await waitForScrollToComplete(browser, { x: 0, y: 12000 })
        await next.patchFile(pagePath, originalContent)
      }
    )
  })

  describe('server action refresh', () => {
    it('should not scroll when refresh() is called from a server action', async () => {
      const browser = await next.browser('/server-action-refresh')

      const initialTimestamp = await browser
        .elementByCss('#server-timestamp')
        .text()

      // Scroll down past the first spacer div
      await scrollTo(browser, { x: 0, y: 1000 })

      // Click the refresh button which calls refresh() via a server action
      await browser.elementByCss('#refresh-button').click()

      // Wait for the action to complete by checking the server timestamp
      await retry(async () => {
        const newTimestamp = await browser
          .elementByCss('#server-timestamp')
          .text()
        expect(newTimestamp).not.toBe(initialTimestamp)
      })

      // Scroll position should be preserved
      await waitForScrollToComplete(browser, { x: 0, y: 1000 })
    })
  })

  // Dev runs these separately; start and deploy reuse the existing build.
  if (!isNextDev) registerScrollRegressions(next)
})
