import path from 'path'
import { nextTestSetup } from 'e2e-utils'
import type * as Playwright from 'playwright'
import { createRouterAct } from 'router-act'
import cheerio from 'cheerio'
import { gate, retry } from 'next-test-utils'

// The `partial-prefetching` fixture enables Partial Prefetching globally via
// the next-config `partialPrefetching: true`, which opts every route into
// runtime Cached Navigations even without a per-segment `prefetch` config.
// @force-gate !dev
describe('cached navigations - global partialPrefetching', () => {
  const { next, isNextDeploy } = nextTestSetup({
    files: path.join(__dirname, 'partial-prefetching'),
  })

  it('runtime-caches a route that has no per-segment prefetch config', async () => {
    let page: Playwright.Page
    const browser = await next.browser('/', {
      async beforePageLoad(p: Playwright.Page) {
        page = p
        await page.clock.install()
      },
    })
    const act = createRouterAct(page)

    // First navigation to /runtime-prefetchable — a route that reads request
    // data but does NOT export any `prefetch` config. The link uses
    // prefetch={false}, so this is a plain navigation with no prefetch.
    await act(
      async () => {
        await browser.elementByCss('a[href="/runtime-prefetchable"]').click()
      },
      { includes: 'Dynamic content' }
    )

    expect(await browser.elementById('cached-content').text()).toContain(
      'Cached content'
    )

    // Navigate back to home
    await browser.back()
    expect(await browser.elementByCss('h1').text()).toBe('Home')

    // Second navigation — under the global `partialPrefetching` config, the
    // request-derived content (searchParams, cookies, headers) was
    // runtime-cached from the first navigation and shows instantly, even with
    // the dynamic request blocked. Only the truly dynamic connection() content
    // needs a server request.
    await act(async () => {
      await act(
        async () => {
          await browser.elementByCss('a[href="/runtime-prefetchable"]').click()
        },
        {
          includes: 'Dynamic content',
          block: true,
        }
      )

      expect(await browser.elementById('cached-content').text()).toContain(
        'Cached content'
      )
      expect(
        await browser.elementById('search-params-boundary').text()
      ).toContain('Search params:')
      expect(await browser.elementById('cookies-boundary').text()).toContain(
        'Cookie:'
      )
      expect(await browser.elementById('headers-boundary').text()).toContain(
        'Header:'
      )
      expect(await browser.elementById('navigation-boundary').text()).toContain(
        'Navigation content'
      )
      expect(await browser.elementById('prefetch-boundary').text()).toContain(
        'Prefetch content'
      )

      // Only connection() shows a Suspense fallback — it's truly dynamic.
      expect(await browser.elementById('connection-boundary').text()).toBe(
        'Loading connection...'
      )
    })

    // After unblocking, the dynamic content resolves too.
    expect(await browser.elementById('connection-boundary').text()).toContain(
      'Dynamic content'
    )
  })

  it('cache values are consistent across the HTML shell, static prefetches, and cached navigations', async () => {
    const href = '/cache-from-rdc'
    const htmlId = 'cached-data'

    // The document must be a cache hit before prefetching starts. Otherwise ISR
    // could replace the cached value between requests.
    let cachedValueFromHTML = ''
    await retry(
      async () => {
        const response = await next.fetch(href)
        expect(response.status).toBe(200)
        const $ = cheerio.load(await response.text())
        cachedValueFromHTML = $(`#${htmlId}`).text()
        expect(cachedValueFromHTML).not.toBe('')
        if (await gate((c) => c.vercel)) {
          expect(response.headers.get('x-vercel-cache')).toBe('HIT')
        }
      },
      isNextDeploy ? 30_000 : 3000
    )

    let page: Playwright.Page
    const browser = await next.browser('/', {
      beforePageLoad(p: Playwright.Page) {
        page = p
      },
    })
    const act = createRouterAct(page, { includeAppShellRequests: true })

    // Reveal a link to the page. This should result in a static prefetch.
    await act(async () => {
      const linkToggle = await browser.elementByCss(
        `[data-prefetch="auto"] input[data-link-accordion="${href}"]`
      )
      await linkToggle.click()
    }, [
      {
        includes: cachedValueFromHTML,
        kind: 'static',
      },
    ])

    //===========================
    // Test client navigation
    //===========================

    // Navigate to the page.
    await act(async () => {
      await browser
        .elementByCss(`[data-prefetch="auto"] a[href="${href}"]`)
        .click()

      // The prefetched shell must match the document before act releases the
      // navigation response.
      expect(await browser.elementById(htmlId).text()).toBe(cachedValueFromHTML)
    }, [{ includes: 'Navigation-only runtime data' }])

    expect(await browser.elementById('runtime-data').text()).toBe(
      'Navigation-only runtime data'
    )

    // The navigation response should also contain the same cache value.
    expect(await browser.elementById(htmlId).text()).toBe(cachedValueFromHTML)

    // Navigate back to the index page.
    await act(() => browser.elementByCss('a[href="/"]').click(), 'no-requests')
    // Then, navigate to the page again (without a prefetch).
    // All the UI is cacheable, so it should be re-used from the client
    // navigation, and we should navigate without any extra requests.
    await act(async () => {
      await browser
        .elementByCss(`[data-prefetch="false"] a[href="${href}"]`)
        .click()
    }, 'no-requests')

    expect(await browser.elementById('runtime-data').text()).toBe(
      'Navigation-only runtime data'
    )

    // The cached client navigation should have the same cache value.
    expect(await browser.elementById(htmlId).text()).toBe(cachedValueFromHTML)

    //===========================
    // Test initial load
    //===========================

    await browser.refresh()

    expect(await browser.elementById('runtime-data').text()).toBe(
      'Navigation-only runtime data'
    )
    // The initial load should have the same cache value.
    expect(await browser.elementById(htmlId).text()).toBe(cachedValueFromHTML)

    // Navigate to the index page.
    await act(() => browser.elementByCss('a[href="/"]').click())
    // Then, navigate back to the page without a prefetch.
    // All the UI is cacheable, so it should be re-used from the initial
    // load, and we should navigate without any extra requests.
    await act(async () => {
      await browser
        .elementByCss(`[data-prefetch="false"] a[href="${href}"]`)
        .click()
    }, 'no-requests')

    expect(await browser.elementById('runtime-data').text()).toBe(
      'Navigation-only runtime data'
    )

    // The cached navigation should have the same cache value.
    expect(await browser.elementById(htmlId).text()).toBe(cachedValueFromHTML)
  })

  it('runtime-caches searchParams on initial HTML load of a static-path PPR route', async () => {
    let page: Playwright.Page
    const browser = await next.browser('/search-params-only?q=hello', {
      beforePageLoad(p: Playwright.Page) {
        page = p
      },
    })
    const act = createRouterAct(page)

    await retry(async () => {
      expect(await browser.elementById('cached-content').text()).toBe(
        'Cached content'
      )
      expect(await browser.elementById('search-params-boundary').text()).toBe(
        'Search params: hello'
      )
      expect(await browser.elementById('connection-boundary').text()).toBe(
        'Dynamic content'
      )
    })

    // Navigate away to the index page.
    await act(() => browser.elementByCss('a[href="/"]').click())
    expect(await browser.elementByCss('h1').text()).toBe('Home')

    // Navigate back to /search-params-only?q=hello with the dynamic request
    // blocked. The searchParams boundary must be cached from the initial load's
    // runtime prefetch instead of falling back to the static shell.
    await act(async () => {
      await act(
        async () => {
          await browser
            .elementByCss('a[href="/search-params-only?q=hello"]')
            .click()
        },
        {
          includes: 'Dynamic content',
          block: true,
        }
      )

      expect(await browser.elementById('cached-content').text()).toBe(
        'Cached content'
      )
      expect(await browser.elementById('search-params-boundary').text()).toBe(
        'Search params: hello'
      )
      expect(await browser.elementById('connection-boundary').text()).toBe(
        'Loading connection...'
      )
    })

    expect(await browser.elementById('connection-boundary').text()).toBe(
      'Dynamic content'
    )
  })

  it('reuses the static shell across query params on initial HTML load when searchParams are not read', async () => {
    let page: Playwright.Page
    const browser = await next.browser('/shell-reuse?utm_source=test', {
      beforePageLoad(p: Playwright.Page) {
        page = p
      },
    })
    const act = createRouterAct(page)

    await retry(async () => {
      expect(await browser.elementById('cached-content').text()).toBe(
        'Cached content'
      )
      expect(await browser.elementById('connection-boundary').text()).toBe(
        'Dynamic content'
      )
    })

    // Navigate away to the index page.
    await act(() => browser.elementByCss('a[href="/"]').click())
    expect(await browser.elementByCss('h1').text()).toBe('Home')

    // Navigate to /shell-reuse without the landing query string. Because the
    // page did not read searchParams, the shell-reused cache entry must match
    // and render the static shell immediately while the dynamic hole streams.
    await act(async () => {
      await act(
        async () => {
          await browser.elementByCss('a[href="/shell-reuse"]').click()
        },
        {
          includes: 'Dynamic content',
          block: true,
        }
      )

      expect(await browser.elementById('cached-content').text()).toBe(
        'Cached content'
      )
      expect(await browser.elementById('connection-boundary').text()).toBe(
        'Loading connection...'
      )
    })

    expect(await browser.elementById('connection-boundary').text()).toBe(
      'Dynamic content'
    )
  })

  it('does not reuse the static shell on initial HTML load when a route calls uncached fetch() options', async () => {
    const htmlRes = await next.fetch('/uncached-fetch')
    expect(htmlRes.status).toBe(200)
    const html = await htmlRes.text()
    expect(html).not.toContain('self.__next_f.push([4,2])')

    let page: Playwright.Page
    const browser = await next.browser('/uncached-fetch', {
      beforePageLoad(p: Playwright.Page) {
        page = p
      },
    })
    const act = createRouterAct(page)

    await retry(async () => {
      expect(await browser.elementById('cached-content').text()).toBe(
        'Cached content'
      )
      expect(await browser.elementById('no-store-boundary').text()).toBe(
        'dynamic-no-store'
      )
      expect(await browser.elementById('no-cache-boundary').text()).toBe(
        'dynamic-no-cache'
      )
      expect(await browser.elementById('revalidate-zero-boundary').text()).toBe(
        'dynamic-revalidate-zero'
      )
      expect(
        await browser.elementById('request-no-store-boundary').text()
      ).toBe('dynamic-request-no-store')
    })

    // Navigate away to the index page.
    await act(() => browser.elementByCss('a[href="/"]').click())
    expect(await browser.elementByCss('h1').text()).toBe('Home')

    // Navigate back to /uncached-fetch with the dynamic request blocked.
    // All four uncached fetch boundaries must show their Suspense fallbacks
    // rather than stale dynamic responses captured into the cached shell.
    await act(async () => {
      await act(
        async () => {
          await browser.elementByCss('a[href="/uncached-fetch"]').click()
        },
        {
          includes: 'dynamic-no-store',
          block: true,
        }
      )

      expect(await browser.elementById('cached-content').text()).toBe(
        'Cached content'
      )
      expect(await browser.elementById('no-store-boundary').text()).toBe(
        'Loading no-store...'
      )
      expect(await browser.elementById('no-cache-boundary').text()).toBe(
        'Loading no-cache...'
      )
      expect(await browser.elementById('revalidate-zero-boundary').text()).toBe(
        'Loading revalidate-zero...'
      )
      expect(
        await browser.elementById('request-no-store-boundary').text()
      ).toBe('Loading request-no-store...')
    })

    expect(await browser.elementById('no-store-boundary').text()).toBe(
      'dynamic-no-store'
    )
    expect(await browser.elementById('no-cache-boundary').text()).toBe(
      'dynamic-no-cache'
    )
    expect(await browser.elementById('revalidate-zero-boundary').text()).toBe(
      'dynamic-revalidate-zero'
    )
    expect(await browser.elementById('request-no-store-boundary').text()).toBe(
      'dynamic-request-no-store'
    )
  })
})
