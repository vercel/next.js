import type { nextTestSetup, Playwright } from 'e2e-utils'
import { check, assertNoConsoleErrors, retry } from 'next-test-utils'

export const getTopScroll = async (browser: Playwright) =>
  await browser.eval('document.documentElement.scrollTop')

const getLeftScroll = async (browser: Playwright) =>
  await browser.eval('document.documentElement.scrollLeft')

export const waitForScrollToComplete = async (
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

export const scrollTo = async (
  browser: Playwright,
  options: { x: number; y: number }
) => {
  await browser.eval(`window.scrollTo(${options.x}, ${options.y})`)
  await waitForScrollToComplete(browser, options)
}

export function registerScrollRegressions(
  next: ReturnType<typeof nextTestSetup>['next'],
  includeLoading = true
) {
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

    if (includeLoading) registerLoadingScrollTests(next)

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

    it('should scroll to top on router.push with different search params on an unprefetched static page', async () => {
      const browser = await next.browser('/static-search-scroll')

      for (const nextPage of [2, 3]) {
        await scrollLinkIntoView(browser, 'static-search-next')
        expect(await getTopScroll(browser)).toBeGreaterThan(0)

        await browser.elementByCss('#static-search-next').click()
        await retry(async () => {
          expect(await browser.elementById('static-search-title').text()).toBe(
            `Page ${nextPage}`
          )
        })
        await waitForScrollToComplete(browser, { x: 0, y: 0 })
      }
    })

    it('should not scroll on router.push with scroll: false when search params change on an unprefetched static page', async () => {
      const browser = await next.browser('/static-search-scroll')

      await scrollLinkIntoView(browser, 'static-search-next-no-scroll')
      const scrollYBeforeClick = await getTopScroll(browser)
      expect(scrollYBeforeClick).toBeGreaterThan(0)

      await browser.elementByCss('#static-search-next-no-scroll').click()
      await retry(async () => {
        expect(await browser.elementById('static-search-title').text()).toBe(
          'Page 2'
        )
      })
      expect(await getTopScroll(browser)).toBeGreaterThan(
        scrollYBeforeClick - 100
      )
    })

    it('should scroll to hash target when search params change on an unprefetched static page', async () => {
      const browser = await next.browser('/static-search-scroll')
      await retry(async () => {
        expect(await browser.elementById('static-search-title').text()).toBe(
          'Page 1'
        )
      })
      await scrollTo(browser, { x: 0, y: 200 })

      await browser.eval(
        `document.getElementById('static-search-next-hash').click()`
      )
      await retry(async () => {
        expect(await browser.elementById('static-search-title').text()).toBe(
          'Page 2'
        )
      })
      await retry(async () => {
        const rect = await browser.eval(
          `(() => { const r = document.getElementById('static-search-bottom').getBoundingClientRect(); return { top: Math.round(r.top), bottom: Math.round(r.bottom), vh: window.innerHeight, scrollY: Math.round(window.scrollY) } })()`
        )
        expect(rect.scrollY).toBeGreaterThan(200)
        expect(rect.top).toBeLessThan(rect.vh)
        expect(rect.bottom).toBeGreaterThan(0)
      })
    })

    it('should scroll to top when clearing search params on an unprefetched static page', async () => {
      const browser = await next.browser('/static-search-scroll?page=2')
      await retry(async () => {
        expect(await browser.elementById('static-search-title').text()).toBe(
          'Page 2'
        )
      })
      await scrollLinkIntoView(browser, 'static-search-clear')
      expect(await getTopScroll(browser)).toBeGreaterThan(0)

      await browser.elementByCss('#static-search-clear').click()
      await retry(async () => {
        expect(await browser.elementById('static-search-title').text()).toBe(
          'Page 1'
        )
      })
      await waitForScrollToComplete(browser, { x: 0, y: 0 })
    })

    it('should preserve scroll on same-URL push on an unprefetched static page', async () => {
      const browser = await next.browser('/static-search-scroll?page=2')
      await retry(async () => {
        expect(await browser.elementById('static-search-title').text()).toBe(
          'Page 2'
        )
      })
      await scrollLinkIntoView(browser, 'static-search-same')
      const scrollYBefore = await getTopScroll(browser)
      expect(scrollYBefore).toBeGreaterThan(0)

      await browser.elementByCss('#static-search-same').click()
      // Give navigation a moment to settle, then verify scroll stayed put.
      await new Promise((r) => setTimeout(r, 800))
      expect(await getTopScroll(browser)).toBeGreaterThan(scrollYBefore - 100)
    })

    it('should scroll to top when a redirect changes search params on an unprefetched static page', async () => {
      const browser = await next.browser('/static-search-scroll')
      await scrollLinkIntoView(browser, 'static-search-redirect')
      expect(await getTopScroll(browser)).toBeGreaterThan(0)

      await browser.elementByCss('#static-search-redirect').click()
      await retry(async () => {
        expect(await browser.elementById('static-search-title').text()).toBe(
          'Page 2'
        )
      })
      await waitForScrollToComplete(browser, { x: 0, y: 0 })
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
}

async function scrollLinkIntoView(browser: Playwright, id: string) {
  // The initial layout may still be settling when the page hydrates.
  await retry(async () => {
    await browser.eval(
      (linkId: string) => document.getElementById(linkId)!.scrollIntoView(),
      id
    )
    expect(await browser.eval('window.scrollY')).toBeGreaterThan(0)
  })
}

export function registerLoadingScrollTests(
  next: ReturnType<typeof nextTestSetup>['next']
) {
  it('should scroll to the loading fallback when the loading boundary is above the new segment', async () => {
    const browser = await next.browser('/loading-above-segment')
    await scrollLinkIntoView(browser, 'to-slow')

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
    await scrollLinkIntoView(browser, 'to-slow-hash')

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
    await scrollLinkIntoView(browser, 'to-slow-hash')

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
    await scrollLinkIntoView(browser, 'to-slow-hash')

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
    await scrollLinkIntoView(browser, 'to-dynamic-2')

    await browser.elementByCss('#to-dynamic-2').click()
    await browser.waitForElementByCss('#loading-above-dynamic-fallback')
    await retry(async () => {
      // The page is still loading, so this scroll came from the fallback.
      expect(
        await browser.eval('document.getElementById("dynamic-page-2") === null')
      ).toBe(true)
      expect(await browser.eval('window.scrollY')).toBe(0)
    })

    await browser.waitForElementByCss('#dynamic-page-2', 10000)
    expect(await browser.eval('window.scrollY')).toBe(0)
  })

  it('should ignore hidden outgoing elements with the same id when scrolling to a pending hash', async () => {
    const browser = await next.browser('/loading-above-segment/dynamic/1')
    await scrollLinkIntoView(browser, 'to-dynamic-2-hash')

    await browser.elementByCss('#to-dynamic-2-hash').click()
    await browser.waitForElementByCss('#loading-above-dynamic-fallback')
    await retry(async () => {
      // Under Cache Components, /dynamic/1 stays in the DOM inside a hidden
      // <Activity> with its own #dynamic-hash-target. The ancestor handler
      // must ignore the hidden node, scroll the fallback into view, and keep
      // the hash pending for /dynamic/2.
      expect(
        await browser.eval('document.getElementById("dynamic-page-2") === null')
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
}
