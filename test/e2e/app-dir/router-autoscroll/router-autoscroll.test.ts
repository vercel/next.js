import { nextTestSetup, type Playwright } from 'e2e-utils'
import { check, assertNoConsoleErrors, retry } from 'next-test-utils'

describe('router autoscrolling on navigation', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname,
  })

  const getTopScroll = async (browser: Playwright) =>
    await browser.eval('document.documentElement.scrollTop')

  const getLeftScroll = async (browser: Playwright) =>
    await browser.eval('document.documentElement.scrollLeft')

  const waitForScrollToComplete = async (
    browser: Playwright,
    options: { x: number; y: number }
  ) => {
    await retry(async function expectScrolledTo() {
      const top = await getTopScroll(browser)
      const left = await getLeftScroll(browser)
      expect({ top, left }).toEqual({ top: options.y, left: options.x })
    })
    await assertNoConsoleErrors(browser)
  }

  const scrollTo = async (
    browser: Playwright,
    options: { x: number; y: number }
  ) => {
    await browser.eval(`window.scrollTo(${options.x}, ${options.y})`)
    await waitForScrollToComplete(browser, options)
  }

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

  describe('refresh after history.replaceState', () => {
    it('should not scroll when router.refresh() follows a replaceState that changed the search params', async () => {
      const browser = await next.browser('/replace-state-refresh')

      const initialTimestamp = await browser
        .elementByCss('#server-timestamp')
        .text()

      await scrollTo(browser, { x: 0, y: 1000 })

      // The documented native History API pattern. The router adopts the new
      // URL but keeps the previous `renderedSearch`, so the refresh below
      // mismatches the server tree and is retried.
      await browser.eval(
        `window.history.replaceState(null, '', '/replace-state-refresh?open=1')`
      )
      await retry(async () => {
        expect(await browser.elementByCss('#search').text()).toBe('open=1')
      })

      await browser.eval(`window.router.refresh()`)

      await retry(async () => {
        const newTimestamp = await browser
          .elementByCss('#server-timestamp')
          .text()
        expect(newTimestamp).not.toBe(initialTimestamp)
      })

      await waitForScrollToComplete(browser, { x: 0, y: 1000 })
    })

    it('should not scroll when a revalidating server action follows a replaceState that changed the search params', async () => {
      const browser = await next.browser('/replace-state-refresh')

      const initialTimestamp = await browser
        .elementByCss('#server-timestamp')
        .text()

      await scrollTo(browser, { x: 0, y: 1000 })

      await browser.eval(
        `window.history.replaceState(null, '', '/replace-state-refresh?open=1')`
      )
      await retry(async () => {
        expect(await browser.elementByCss('#search').text()).toBe('open=1')
      })

      await browser.elementByCss('#refresh-button').click()

      await retry(async () => {
        const newTimestamp = await browser
          .elementByCss('#server-timestamp')
          .text()
        expect(newTimestamp).not.toBe(initialTimestamp)
      })

      await waitForScrollToComplete(browser, { x: 0, y: 1000 })
    })
  })

  describe('bugs', () => {
    it('Should scroll to the top of the layout when the first child is display none', async () => {
      const browser = await next.browser('/')
      await browser.eval('window.scrollTo(0, 500)')
      await browser
        .elementByCss('#to-invisible-first-element')
        .click()
        .waitForElementByCss('#content-that-is-visible')
      await check(() => browser.eval('window.scrollY'), 0)
    })

    it('Should scroll to the top of the layout when the first child is position fixed', async () => {
      const browser = await next.browser('/')
      await browser.eval('window.scrollTo(0, 500)')
      await browser
        .elementByCss('#to-fixed-first-element')
        .click()
        .waitForElementByCss('#content-that-is-visible')
      await check(() => browser.eval('window.scrollY'), 0)
    })

    it('Should scroll to the top of the layout when the first child is position sticky', async () => {
      const browser = await next.browser('/')
      await browser.eval('window.scrollTo(0, 500)')
      await browser
        .elementByCss('#to-sticky-first-element')
        .click()
        .waitForElementByCss('#content-that-is-visible')
      await check(() => browser.eval('window.scrollY'), 0)
    })

    it('Should apply scroll when loading.js is used', async () => {
      const browser = await next.browser('/')
      await browser.eval('window.scrollTo(0, 500)')
      await browser.elementByCss('#to-loading-scroll').click()
      await browser.waitForElementByCss('#loading-component')
      await check(() => browser.eval('window.scrollY'), 0)
      await browser.waitForElementByCss('#content-that-is-visible')
      await check(() => browser.eval('window.scrollY'), 0)
    })

    it('should scroll to the loading fallback when the loading boundary is above the new segment', async () => {
      const browser = await next.browser('/loading-above-segment')
      await browser.eval(`document.getElementById("to-slow").scrollIntoView()`)
      expect(await browser.eval('window.scrollY')).toBeGreaterThan(0)

      await browser.elementByCss('#to-slow').click()
      await browser.waitForElementByCss('#loading-above-segment-fallback')
      await retry(async () => {
        // The page is still loading, so this scroll came from the fallback.
        expect(
          await browser.eval('document.getElementById("slow-page") === null')
        ).toBe(true)
        expect(await browser.eval('window.scrollY')).toBe(0)
      })

      // Scrolling while the fallback is shown should not be overwritten when
      // the page finishes loading (the scroll ref was already consumed).
      await browser.eval('window.scrollTo(0, 500)')
      expect(await browser.eval('window.scrollY')).toBe(500)

      await browser.waitForElementByCss('#slow-page', 10000)
      expect(await browser.eval('window.scrollY')).toBe(500)
    })

    it('should scroll to the loading fallback, then to the hash target once it mounts', async () => {
      const browser = await next.browser('/loading-above-segment')
      await browser.eval(
        `document.getElementById("to-slow-hash").scrollIntoView()`
      )
      expect(await browser.eval('window.scrollY')).toBeGreaterThan(0)

      await browser.elementByCss('#to-slow-hash').click()
      await browser.waitForElementByCss('#loading-above-segment-fallback')
      await retry(async () => {
        // The page is still loading, so this scroll came from the fallback.
        expect(
          await browser.eval('document.getElementById("hash-target") === null')
        ).toBe(true)
        expect(await browser.eval('window.scrollY')).toBe(0)
      })

      await browser.waitForElementByCss('#hash-target', 10000)
      await retry(async () => {
        expect(
          await browser.eval(
            'Math.round(document.getElementById("hash-target").getBoundingClientRect().top)'
          )
        ).toBe(0)
      })
    })

    it('should not leak a pending hash into a subsequent navigation without a hash', async () => {
      const browser = await next.browser('/loading-above-segment')
      await browser.eval(
        `document.getElementById("to-slow-hash").scrollIntoView()`
      )
      expect(await browser.eval('window.scrollY')).toBeGreaterThan(0)

      await browser.elementByCss('#to-slow-hash').click()
      await browser.waitForElementByCss('#loading-above-segment-fallback')
      await retry(async () => {
        expect(
          await browser.eval('document.getElementById("hash-target") === null')
        ).toBe(true)
        expect(await browser.eval('window.scrollY')).toBe(0)
      })

      // Before /slow resolves, scroll down on the loading fallback and
      // navigate away to a URL without a hash. The pending hash must not
      // leak into the new navigation and suppress its scroll-to-top.
      await browser.eval(
        `document.getElementById("cancel-to-loading-above-segment").scrollIntoView()`
      )
      expect(await browser.eval('window.scrollY')).toBeGreaterThan(0)

      await browser.elementByCss('#cancel-to-loading-above-segment').click()
      await browser.waitForElementByCss('#to-slow')
      await retry(async () => {
        expect(await browser.eval('window.scrollY')).toBe(0)
      })
    })

    it('should not scroll when navigating away with scroll={false} during a pending hash', async () => {
      const browser = await next.browser('/loading-above-segment')
      await browser.eval(
        `document.getElementById("to-slow-hash").scrollIntoView()`
      )
      expect(await browser.eval('window.scrollY')).toBeGreaterThan(0)

      await browser.elementByCss('#to-slow-hash').click()
      await browser.waitForElementByCss('#loading-above-segment-fallback')
      await retry(async () => {
        expect(
          await browser.eval('document.getElementById("hash-target") === null')
        ).toBe(true)
        expect(await browser.eval('window.scrollY')).toBe(0)
      })

      await browser.eval(
        `document.getElementById("cancel-no-scroll").scrollIntoView()`
      )
      const scrollYBeforeClick = await browser.eval('window.scrollY')
      expect(scrollYBeforeClick).toBeGreaterThan(0)

      await browser.elementByCss('#cancel-no-scroll').click()
      await browser.waitForElementByCss('#to-slow')
      expect(await browser.eval('window.scrollY')).toBeGreaterThan(
        scrollYBeforeClick - 100
      )
    })

    it('should scroll to the loading fallback when a path param changes and the loading boundary is above it', async () => {
      const browser = await next.browser('/loading-above-segment/dynamic/1')
      await retry(async () => {
        await browser.eval(
          `document.getElementById("to-dynamic-2").scrollIntoView()`
        )
        expect(await browser.eval('window.scrollY')).toBeGreaterThan(0)
      })

      await browser.elementByCss('#to-dynamic-2').click()
      await browser.waitForElementByCss('#loading-above-dynamic-fallback')
      await retry(async () => {
        // The page is still loading, so this scroll came from the fallback.
        expect(
          await browser.eval(
            'document.getElementById("dynamic-page-2") === null'
          )
        ).toBe(true)
        expect(await browser.eval('window.scrollY')).toBe(0)
      })

      await browser.waitForElementByCss('#dynamic-page-2', 10000)
      expect(await browser.eval('window.scrollY')).toBe(0)
    })

    it('should ignore hidden outgoing elements with the same id when scrolling to a pending hash', async () => {
      const browser = await next.browser('/loading-above-segment/dynamic/1')
      await retry(async () => {
        await browser.eval(
          `document.getElementById("to-dynamic-2-hash").scrollIntoView()`
        )
        expect(await browser.eval('window.scrollY')).toBeGreaterThan(0)
      })

      await browser.elementByCss('#to-dynamic-2-hash').click()
      await browser.waitForElementByCss('#loading-above-dynamic-fallback')
      await retry(async () => {
        // Under Cache Components, /dynamic/1 stays in the DOM inside a hidden
        // <Activity> with its own #dynamic-hash-target. The ancestor handler
        // must ignore the hidden node, scroll the fallback into view, and keep
        // the hash pending for /dynamic/2.
        expect(
          await browser.eval(
            'document.getElementById("dynamic-page-2") === null'
          )
        ).toBe(true)
        expect(await browser.eval('window.scrollY')).toBe(0)
      })

      await browser.waitForElementByCss('#dynamic-page-2', 10000)
      await retry(async () => {
        const result = await browser.eval(`(() => {
          const matches = Array.from(document.querySelectorAll('#dynamic-hash-target'))
          const visible = matches.find((el) => el.checkVisibility())
          return visible
            ? { text: visible.textContent, top: Math.round(visible.getBoundingClientRect().top) }
            : null
        })()`)
        expect(result).toEqual({ text: 'Dynamic hash target 2', top: 0 })
      })
    })

    it('should not throw when refreshing a URL with a malformed hash', async () => {
      const browser = await next.browser('/10/10000/100/1000/page1#100%')
      await scrollTo(browser, { x: 0, y: 12000 })

      await browser.eval(`window.router.refresh()`)
      await waitForScrollToComplete(browser, { x: 0, y: 12000 })

      const pageErrors = (await browser.log()).filter(
        (log) => log.source === 'error'
      )
      expect(pageErrors).toEqual([])
    })

    it('should scroll to top when navigating to same page with different search params', async () => {
      const browser = await next.browser('/loading-scroll?skipSleep=1')

      await retry(async () => {
        // scroll to the links at the bottom of the page
        await browser.eval(`document.getElementById("pages").scrollIntoView()`)

        // grab the current scroll position
        const scrollY = await browser.eval(`window.scrollY`)

        // sanity check: we should not be scrolled to the top
        expect(scrollY).not.toBe(0)
      })

      // click a link
      await browser.elementByCss("a[href='?page=2&skipSleep=1']").click()

      // assert the new page id has been committed
      expect(await browser.elementById('current-page').text()).toBe('2')

      await retry(async () => {
        // we should have scrolled to the top
        expect(await browser.eval(`window.scrollY`)).toBe(0)
      })
    })
  })

  it('should scroll to top even if React hoists children', async () => {
    const browser = await next.browser('/')

    // scroll to bottom
    await browser.eval(
      `window.scrollTo(0, ${await browser.eval('document.documentElement.scrollHeight')})`
    )
    // Just need to scroll by something
    expect(await getTopScroll(browser)).toBeGreaterThan(0)

    await browser.elementByCss('[href="/hoisted"]').click()
    expect(
      await browser.eval('document.documentElement.scrollHeight')
    ).toBeGreaterThan(0)
    await waitForScrollToComplete(browser, { x: 0, y: 0 })
  })
})
