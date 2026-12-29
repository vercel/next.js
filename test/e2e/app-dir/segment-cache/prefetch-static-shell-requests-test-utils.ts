import type { NextInstance } from 'e2e-utils'
import type * as Playwright from 'playwright'
import { createRouterAct } from 'router-act'

export function testPrefetchStaticShellRequests(next: NextInstance) {
  it('prefetches a fully static route with static requests only, then navigates instantly from cache', async () => {
    let page: Playwright.Page
    const browser = await next.browser('/', {
      beforePageLoad(p: Playwright.Page) {
        page = p
      },
    })
    const act = createRouterAct(page, { includeAppShellRequests: true })

    // Reveal the LinkAccordion for /fully-static. The route accesses no
    // runtime data, so its tree carries the static-prefetch hint and the
    // Shell phase attempts static per-segment prefetches. The static
    // responses are complete, so no runtime shell request fires.
    await act(async () => {
      await browser
        .elementByCss('input[data-link-accordion="/fully-static"]')
        .click()
    }, [
      // The shell content arrives in a static per-segment response...
      { includes: 'Fully static page content', kind: 'static' },
      // ...and must NOT arrive in a runtime prefetch response — the
      // static attempt was sufficient, so no runtime request fires.
      {
        includes: 'Fully static page content',
        kind: 'runtime',
        block: 'reject',
      },
    ])

    // Navigate to the prefetched route. Everything was cached by the static
    // prefetch, so the navigation completes without any requests.
    await act(async () => {
      await browser.elementByCss('a[href="/fully-static"]').click()
      expect(await browser.elementById('page-content').text()).toBe(
        'Fully static page content'
      )
    }, 'no-requests')
  })

  it('prefetches a fully static route that uses navigation() with static requests only, then navigates instantly from cache', async () => {
    let page: Playwright.Page
    const browser = await next.browser('/', {
      beforePageLoad(p: Playwright.Page) {
        page = p
      },
    })
    const act = createRouterAct(page, { includeAppShellRequests: true })

    // Reveal the LinkAccordion for /uses-navigation-static. The route accesses no
    // runtime data, so its tree carries the static-prefetch hint and the
    // Shell phase attempts static per-segment prefetches. The static
    // responses are complete, so no runtime shell request fires.
    await act(async () => {
      await browser
        .elementByCss('input[data-link-accordion="/uses-navigation-static"]')
        .click()
    }, [
      // The shell content arrives in a static per-segment response...
      {
        includes: 'Fully static page content (with navigation())',
        kind: 'static',
      },
      // ...and must NOT arrive in a runtime prefetch response — the
      // static attempt was sufficient, so no runtime request fires.
      {
        includes: 'Fully static page content (with navigation())',
        kind: 'runtime',
        block: 'reject',
      },
    ])

    // Navigate to the prefetched route. Everything was cached by the static
    // prefetch, so the navigation completes without any requests.
    await act(async () => {
      await browser.elementByCss('a[href="/uses-navigation-static"]').click()
      expect(await browser.elementById('page-content').text()).toBe(
        'Fully static page content (with navigation())'
      )
    }, 'no-requests')
  })

  it('prefetches a fully static route that uses prefetch() with static requests only, then navigates instantly from cache', async () => {
    let page: Playwright.Page
    const browser = await next.browser('/', {
      beforePageLoad(p: Playwright.Page) {
        page = p
      },
    })
    const act = createRouterAct(page, { includeAppShellRequests: true })

    // prefetch() resolves during a static prerender, and the route accesses no
    // runtime data, so the static attempt is sufficient.
    await act(async () => {
      await browser
        .elementByCss('input[data-link-accordion="/uses-prefetch-static"]')
        .click()
    }, [
      {
        includes: 'Fully static page content (with prefetch())',
        kind: 'static',
      },
      {
        includes: 'Fully static page content (with prefetch())',
        kind: 'runtime',
        block: 'reject',
      },
    ])

    await act(async () => {
      await browser.elementByCss('a[href="/uses-prefetch-static"]').click()
      expect(await browser.elementById('page-content').text()).toBe(
        'Fully static page content (with prefetch())'
      )
    }, 'no-requests')
  })

  it('uses a runtime shell when the page reads cookies', async () => {
    let page: Playwright.Page
    const browser = await next.browser('/', {
      beforePageLoad(p: Playwright.Page) {
        page = p
      },
    })
    const act = createRouterAct(page, { includeAppShellRequests: true })

    // Reveal the LinkAccordion for /uses-cookies. The page reads cookies in
    // the shell stage of every prerender, so the tree hint is unset and the
    // Shell phase issues the runtime shell request for the new part of the
    // tree directly, with no static shell attempt preceding it. (The shared
    // part — the root layout — is outside the hint's scope: it always gets
    // the ordinary static prefetch, which here is a cache hit against the
    // initial page load's seed data, so no request fires for it.)
    await act(async () => {
      await browser
        .elementByCss('input[data-link-accordion="/uses-cookies"]')
        .click()
    }, [
      // Cookies are included in the runtime shell.
      { includes: 'cookie-content', kind: 'runtime' },
      // No static attempt for the new part: the page content must not
      // arrive in a static per-segment response. (The route tree prefetch
      // is also `kind: 'static'`, but its response doesn't contain rendered
      // page content, so it can't match this.)
      {
        includes: 'Cookies page shell text',
        kind: 'static',
        block: 'reject',
      },
      // The runtime shell request covers only the new part of the tree:
      // the shared root layout's content must never arrive in a
      // runtime response.
      {
        includes: 'Root layout static text',
        kind: 'runtime',
        block: 'reject',
      },
    ])
  })

  it('uses a static app shell when the page reads searchParams', async () => {
    let page: Playwright.Page
    const browser = await next.browser('/', {
      beforePageLoad(p: Playwright.Page) {
        page = p
      },
    })
    const act = createRouterAct(page, { includeAppShellRequests: true })

    // Reveal the LinkAccordion for /uses-search-params?q=test.
    // Accessing runtime data means that a runtime prefetch would provide more data,
    // but this should not affect the shell, which doesn't have access to searchParams.
    await act(async () => {
      await browser
        .elementByCss(
          'input[data-prefetch="auto"][data-link-accordion="/uses-search-params?q=test"]'
        )
        .click()
    }, [
      // The shell is static
      { includes: 'Search params page shell text', kind: 'static' },
      // No runtime requests should occur.
      {
        includes: '',
        kind: 'runtime',
        block: 'reject',
      },
    ])

    // When navigating, we should show the shell, without search params.
    await act(async () => {
      await browser.elementByCss('a[href="/uses-search-params?q=test"]').click()
      expect(await browser.elementById('page-content').text()).toBe(
        `Search params page shell text`
      )
      expect(await browser.elementById('search-loading').text()).toBe(
        'Loading query...'
      )
    }, [
      {
        includes: 'Query: test',
      },
    ])

    // Search params arrive in the navigation response.
    expect(await browser.elementById('search-content').text()).toBe(
      `Query: test`
    )
  })

  it('speculative: uses a runtime prefetch when the page reads searchParams', async () => {
    let page: Playwright.Page
    const browser = await next.browser('/', {
      beforePageLoad(p: Playwright.Page) {
        page = p
      },
    })
    const act = createRouterAct(page, { includeAppShellRequests: true })

    // Reveal the LinkAccordion for /uses-search-params?q=test.
    // Accessing runtime data means that a runtime prefetch would provide more data,
    // so that's what we should use.
    await act(async () => {
      await browser
        .elementByCss(
          'input[data-prefetch="true"][data-link-accordion="/uses-search-params?q=test"]'
        )
        .click()
    }, [
      // The shell is static
      { includes: 'Search params page shell text', kind: 'static' },
      // The prefetch is runtime
      {
        includes: 'Query: test',
        kind: 'runtime',
      },
    ])

    // When navigating, we should show the runtime prefetch.
    await act(
      async () => {
        await browser
          .elementByCss('a[href="/uses-search-params?q=test"]')
          .click()

        expect(await browser.elementById('search-content').text()).toBe(
          `Query: test`
        )
      },
      // The runtime prefetch is complete.
      'no-requests'
    )

    expect(await browser.elementById('search-content').text()).toBe(
      `Query: test`
    )
  })

  it("uses a static app shell for a partial segment that calls runtime APIs but doesn't await them", async () => {
    let page: Playwright.Page
    const browser = await next.browser('/', {
      beforePageLoad(p: Playwright.Page) {
        page = p
      },
    })
    const act = createRouterAct(page, { includeAppShellRequests: true })

    // Reveal the LinkAccordion for /runtime-called-but-not-awaited.
    // No runtime data was awaited, so a static app shell is sufficient
    // (a runtime app shell would not provide more data)
    await act(async () => {
      await browser
        .elementByCss(
          'input[data-link-accordion="/runtime-called-but-not-awaited"]'
        )
        .click()
    }, [
      { includes: 'Runtime APIs called but not awaited', kind: 'static' },
      // We only expect a static prefetch.
      {
        includes: 'Runtime APIs called but not awaited',
        kind: 'runtime',
        block: 'reject',
      },
      { includes: 'Dynamic content', kind: 'runtime', block: 'reject' },
    ])

    // Navigate. The prefetched shell renders instantly, and the dynamic data arrives
    // later, as part of the navigation request.
    await act(
      async () => {
        await browser
          .elementByCss('a[href="/runtime-called-but-not-awaited"]')
          .click()

        // While the navigation response is blocked (we're still inside the
        // `act` scope), the prefetched shell is already visible, with the
        // loading fallback in place of the dynamic content.
        expect(await browser.elementById('page-content').text()).toBe(
          'Runtime APIs called but not awaited'
        )
        expect(await browser.elementById('dynamic-loading').text()).toBe(
          'Loading dynamic content...'
        )
      },
      // The dynamic content streams in with the navigation response.
      { includes: 'Dynamic content' }
    )

    expect(await browser.elementById('dynamic-content').text()).toBe(
      'Dynamic content'
    )
  })

  it('uses a static app shell for a partial segment that only awaits params after dynamic data', async () => {
    let page: Playwright.Page
    const browser = await next.browser('/', {
      beforePageLoad(p: Playwright.Page) {
        page = p
      },
    })
    const act = createRouterAct(page, { includeAppShellRequests: true })

    // Reveal the LinkAccordion for /params-used-after-dynamic/1.
    // No runtime data was awaited, so a static app shell is sufficient
    // (a runtime app shell would not provide more data)
    await act(async () => {
      await browser
        .elementByCss(
          'input[data-link-accordion="/params-used-after-dynamic/1"]'
        )
        .click()
    }, [
      { includes: 'Params awaited after dynamic data', kind: 'static' },
      // We only expect a static prefetch, no runtime requests.
      {
        includes: 'Params awaited after dynamic data',
        kind: 'runtime',
        block: 'reject',
      },
      { includes: 'Dynamic content', kind: 'runtime', block: 'reject' },
    ])

    // Navigate to an unprefetched link with a different param value.
    // This should re-use the app shell that we got when we prefetched /1.
    await act(
      async () => {
        await browser
          .elementByCss('a[href="/params-used-after-dynamic/2"]')
          .click()

        // While the navigation response is blocked (we're still inside the
        // `act` scope), the prefetched shell is already visible, with the
        // loading fallback in place of the dynamic content.
        expect(await browser.elementById('page-content').text()).toBe(
          'Params awaited after dynamic data'
        )
        expect(await browser.elementById('dynamic-loading').text()).toBe(
          'Loading dynamic content...'
        )
      },
      // The dynamic content streams in with the navigation response.
      { includes: 'Dynamic content' }
    )

    expect(await browser.elementById('dynamic-content').text()).toBe(
      'Dynamic content'
    )
    expect(await browser.elementById('param-value').text()).toBe('Post: 2')
  })

  describe('fallback params after navigation()', () => {
    it('uses a static app shell for a page that awaits fallback params after navigation()', async () => {
      let page: Playwright.Page
      const browser = await next.browser('/', {
        beforePageLoad(p: Playwright.Page) {
          page = p
        },
      })
      const act = createRouterAct(page, { includeAppShellRequests: true })

      // Reveal a prefetch-auto link to /params-used-after-navigation/1.
      // Runtime data was only awaited after navigation(), so a static app shell is sufficient
      // (a runtime app shell would not provide more data, because it does not include navigation())
      await act(async () => {
        await browser
          .elementByCss(
            'input[data-prefetch="auto"][data-link-accordion="/params-used-after-navigation/1"]'
          )
          .click()
      }, [
        // We only expect a static prefetch, no runtime requests.
        { includes: 'Params awaited after navigation', kind: 'static' },
        // The param is not static, so it should not be part of the prefetch.
        {
          includes: 'Post: 1',
          block: 'reject',
        },
        {
          includes: '',
          kind: 'runtime',
          block: 'reject',
        },
      ])

      // Navigate to an unprefetched link with a different param value.
      // This should re-use the prefetch that we got from '1'.
      await act(
        async () => {
          await browser
            .elementByCss('a[href="/params-used-after-navigation/2"]')
            .click()

          expect(await browser.elementById('page-content').text()).toBe(
            'Params awaited after navigation'
          )

          // `navigation()` *does* resolve in static prefetches, so we have navigation-gated
          // content. The static prefetch does not vary on params (because the param
          // is a fallback), so we're using it instead of the shell, and navigation content
          // is visible.
          expect(await browser.elementById('navigation-content').text()).toBe(
            'Navigation content'
          )
          expect(await browser.elementById('param-loading').text()).toBe(
            'Loading param content...'
          )
        },
        // The param-dependent content streams in with the navigation response.
        { includes: 'Post: 2' }
      )

      expect(await browser.elementById('navigation-content').text()).toBe(
        'Navigation content'
      )
      expect(await browser.elementById('param-value').text()).toBe('Post: 2')
    })

    it('speculative: uses a static prefetch for a `prefetch={true}` link to a page that awaits fallback params after navigation()', async () => {
      let page: Playwright.Page
      const browser = await next.browser('/', {
        beforePageLoad(p: Playwright.Page) {
          page = p
        },
      })
      const act = createRouterAct(page, { includeAppShellRequests: true })

      // Reveal a prefetch-true link to /params-used-after-navigation/1.
      // Runtime data was only awaited after navigation(), so a static prefetch is sufficient
      // (a runtime prefetch would not provide more data, because it does not include navigation())
      await act(async () => {
        await browser
          .elementByCss(
            'input[data-prefetch="true"][data-link-accordion="/params-used-after-navigation/1"]'
          )
          .click()
      }, [
        // We only expect a static prefetch, no runtime requests.
        { includes: 'Params awaited after navigation', kind: 'static' },
        // The param is not static, so it should not be part of the prefetch.
        {
          includes: 'Post: 1',
          block: 'reject',
        },
        {
          includes: '',
          kind: 'runtime',
          block: 'reject',
        },
      ])

      // Navigate to the prefetched link.
      // We should show the prefetch while navigating.
      await act(
        async () => {
          await browser
            .elementByCss('a[href="/params-used-after-navigation/1"]')
            .click()

          expect(await browser.elementById('page-content').text()).toBe(
            'Params awaited after navigation'
          )

          // `navigation()` *does* resolve in static prefetches, so we have navigation-gated
          // content. The static prefetch does not vary on params (because the param
          // is a fallback), so we're using it instead of the shell, and navigation content
          // is visible.
          expect(await browser.elementById('navigation-content').text()).toBe(
            'Navigation content'
          )
          expect(await browser.elementById('param-loading').text()).toBe(
            'Loading param content...'
          )
        },
        // The param-dependent content streams in with the navigation response.
        { includes: 'Post: 1' }
      )

      expect(await browser.elementById('param-value').text()).toBe('Post: 1')
    })

    it('speculative: uses a runtime request for a `prefetch="navigation` link to a page that awaits fallback params after navigation()', async () => {
      let page: Playwright.Page
      const browser = await next.browser('/', {
        beforePageLoad(p: Playwright.Page) {
          page = p
        },
      })
      const act = createRouterAct(page, { includeAppShellRequests: true })

      // Reveal a prefetch-true link to /params-used-after-navigation/1.
      // Runtime data was only awaited after navigation(), so a static prefetch is sufficient
      // (a runtime prefetch would not provide more data, because it does not include navigation())
      await act(async () => {
        await browser
          .elementByCss(
            'input[data-prefetch="navigation"][data-link-accordion="/params-used-after-navigation/1"]'
          )
          .click()
      }, [
        // Static shell
        { includes: 'Params awaited after navigation', kind: 'static' },
        // Runtime navigation
        {
          includes: 'Post: 1',
          kind: 'runtime',
        },
      ])

      // Navigate to the prefetched link.
      await act(
        async () => {
          await browser
            .elementByCss('a[href="/params-used-after-navigation/1"]')
            .click()

          expect(await browser.elementById('page-content').text()).toBe(
            'Params awaited after navigation'
          )

          expect(await browser.elementById('navigation-content').text()).toBe(
            'Navigation content'
          )
          expect(await browser.elementById('param-value').text()).toBe(
            'Post: 1'
          )
        },
        // The prefetch was complete, so it shouldn't need any additional requests.
        'no-requests'
      )

      expect(await browser.elementById('param-value').text()).toBe('Post: 1')
    })
  })

  const getPathnameFromHref = (href: string) =>
    new URL(href, 'http://__n').pathname

  it('uses a static shell for a partial segment that has a param-dependent icon.tsx', async () => {
    let page: Playwright.Page
    const browser = await next.browser('/', {
      beforePageLoad(p: Playwright.Page) {
        page = p
      },
    })
    const act = createRouterAct(page, { includeAppShellRequests: true })

    // Reveal a prefetch-auto link to /params-used-in-icon/1.
    // No runtime data was awaited in the page itself during the prerender.
    // The head is param-dependent because it needs to link to the
    // param-dependent icon:
    //
    //   <link rel="icon" href="/params-used-in-icon/1/icon">
    //
    // but this should not affect the shell, which cannot access params anyway.
    await act(async () => {
      await browser
        .elementByCss(
          'input[data-prefetch="auto"][data-link-accordion="/params-used-in-icon/1"]'
        )
        .click()
    }, [
      // The shell is static.
      {
        includes: 'Params awaited in icon.tsx and after dynamic data',
        kind: 'static',
      },
      // No runtime requests should occur.
      {
        includes: '',
        kind: 'runtime',
        block: 'reject',
      },
      { includes: 'Dynamic content', block: 'reject' },
    ])

    // Navigate to an unprefetched link with a different param value.
    // We should show the app shell that we got when we prefetched /1.
    await act(
      async () => {
        await browser.elementByCss('a[href="/params-used-in-icon/2"]').click()

        expect(await browser.elementById('page-content').text()).toBe(
          'Params awaited in icon.tsx and after dynamic data'
        )

        // The icon is param-dependent and should not be part of the shell.
        expect(await browser.locator('link[rel="icon"]').count()).toBe(0)

        // No dynamic content yet.
        expect(await browser.elementById('dynamic-loading').text()).toBe(
          'Loading dynamic content...'
        )
      },
      // The dynamic content streams in with the navigation response.
      { includes: 'Dynamic content' }
    )

    expect(await browser.elementById('dynamic-content').text()).toBe(
      'Dynamic content'
    )

    expect(
      getPathnameFromHref(
        await browser.elementByCss('link[rel="icon"]').getAttribute('href')
      )
    ).toEqual('/params-used-in-icon/2/icon')

    expect(await browser.elementById('param-value').text()).toBe('Post: 2')
  })

  it('speculative: uses a runtime prefetch for a partial segment that has a param-dependent icon.tsx', async () => {
    let page: Playwright.Page
    const browser = await next.browser('/', {
      beforePageLoad(p: Playwright.Page) {
        page = p
      },
    })
    const act = createRouterAct(page, { includeAppShellRequests: true })

    // Reveal a prefetch-true link for /params-used-in-icon/1.
    // No runtime data was awaited in the page itself during the prerender.
    // The head is param-dependent because it needs to link to the
    // param-dependent icon:
    //
    //   <link rel="icon" href="/params-used-in-icon/1/icon">
    //
    // This affects the prefetch, which should be runtime.

    const iconLinkPathname = '/params-used-in-icon/1/icon'

    await act(async () => {
      await browser
        .elementByCss(
          'input[data-prefetch="true"][data-link-accordion="/params-used-in-icon/1"]'
        )
        .click()
    }, [
      // The shell is static.
      {
        includes: 'Params awaited in icon.tsx and after dynamic data',
        kind: 'static',
      },
      // The prefetch is runtime.
      {
        includes: iconLinkPathname,
        kind: 'runtime',
      },
      { includes: 'Dynamic content', block: 'reject' },
    ])

    // We should show the prefetch while navigating.
    await act(
      async () => {
        await browser.elementByCss('a[href="/params-used-in-icon/1"]').click()

        expect(await browser.elementById('page-content').text()).toBe(
          'Params awaited in icon.tsx and after dynamic data'
        )

        // TODO: for some reason, the prefetched icon is not shown while navigating
        // expect(
        //   getPathnameFromHref(
        //     await browser.elementByCss('link[rel="icon"]').getAttribute('href')
        //   )
        // ).toEqual(iconLinkPathname)

        // No dynamic content yet.
        expect(await browser.elementById('dynamic-loading').text()).toBe(
          'Loading dynamic content...'
        )
      },
      // The dynamic content streams in with the navigation response.
      { includes: 'Dynamic content' }
    )

    expect(
      getPathnameFromHref(
        await browser.elementByCss('link[rel="icon"]').getAttribute('href')
      )
    ).toEqual(iconLinkPathname)

    expect(await browser.elementById('dynamic-content').text()).toBe(
      'Dynamic content'
    )
    expect(await browser.elementById('param-value').text()).toBe('Post: 1')
  })

  it('uses a static shell for a partial segment whose holes are dynamic (connection)', async () => {
    let page: Playwright.Page
    const browser = await next.browser('/', {
      beforePageLoad(p: Playwright.Page) {
        page = p
      },
    })
    const act = createRouterAct(page, { includeAppShellRequests: true })

    // Reveal a prefetch-auto link to /uses-connection. `connection()` is
    // dynamic data (it hangs during runtime prerenders too), so it's not
    // recorded as a runtime-data access -- the page segment is partial, but
    // it's sufficient — a runtime shell would have the same hole.
    await act(async () => {
      await browser
        .elementByCss(
          'input[data-prefetch="auto"][data-link-accordion="/uses-connection"]'
        )
        .click()
    }, [
      { includes: 'Connection page shell text', kind: 'static' },
      // No runtime requests or dynamic content.
      {
        includes: '',
        kind: 'runtime',
        block: 'reject',
      },
      { includes: 'Connection content', block: 'reject' },
    ])

    // We should show the shell while navigating.
    await act(
      async () => {
        await browser.elementByCss('a[href="/uses-connection"]').click()

        expect(await browser.elementById('page-content').text()).toBe(
          'Connection page shell text'
        )
        expect(await browser.elementById('connection-loading').text()).toBe(
          'Loading connection content...'
        )
      },
      // The dynamic content streams in with the navigation response.
      { includes: 'Connection content' }
    )
    expect(await browser.elementById('connection-content').text()).toBe(
      'Connection content'
    )
  })

  it('speculative: uses a static prefetch for a partial segment whose holes are dynamic (connection)', async () => {
    let page: Playwright.Page
    const browser = await next.browser('/', {
      beforePageLoad(p: Playwright.Page) {
        page = p
      },
    })
    const act = createRouterAct(page, { includeAppShellRequests: true })

    // Reveal a prefetch-true link to /uses-connection. `connection()` is
    // dynamic data (it hangs during runtime prerenders too), so it's not
    // recorded as a runtime-data access -- the page segment is partial, but
    // it's sufficient — a runtime shell would have the same hole.
    await act(async () => {
      await browser
        .elementByCss(
          'input[data-prefetch="auto"][data-link-accordion="/uses-connection"]'
        )
        .click()
    }, [
      { includes: 'Connection page shell text', kind: 'static' },
      // No runtime requests or dynamic content.
      {
        includes: '',
        kind: 'runtime',
        block: 'reject',
      },
      { includes: 'Connection content', block: 'reject' },
    ])

    // We should show the prefetch while navigating.
    await act(
      async () => {
        await browser.elementByCss('a[href="/uses-connection"]').click()

        expect(await browser.elementById('page-content').text()).toBe(
          'Connection page shell text'
        )
        expect(await browser.elementById('connection-loading').text()).toBe(
          'Loading connection content...'
        )
      },
      // The dynamic content streams in with the navigation response.
      { includes: 'Connection content' }
    )
    expect(await browser.elementById('connection-content').text()).toBe(
      'Connection content'
    )
  })

  describe('runtime APIs after navigation()', () => {
    it('uses a static shell for a page that calls runtime APIs after navigation()', async () => {
      let page: Playwright.Page
      const browser = await next.browser('/', {
        beforePageLoad(p: Playwright.Page) {
          page = p
        },
      })
      const act = createRouterAct(page, { includeAppShellRequests: true })

      await act(async () => {
        await browser
          .elementByCss(
            'input[data-prefetch="auto"][data-link-accordion="/uses-runtime-after-navigation"]'
          )
          .click()
      }, [
        // In a static prerender, navigation() is allowed to resolve,
        // so content behind navigation() will be part of a static prefetch.
        { includes: 'Navigation content', kind: 'static' },
        // No runtime request should fire.
        {
          includes: 'Runtime APIs called after navigation()',
          kind: 'runtime',
          block: 'reject',
        },
        // Runtime data should not be included.
        {
          includes: 'Runtime content',
          block: 'reject',
        },
      ])

      // Navigate. The prefetched shell renders instantly; the dynamic hole is
      // filled by the navigation-time dynamic request, as always.
      await act(
        async () => {
          await browser
            .elementByCss('a[href="/uses-runtime-after-navigation"]')
            .click()

          // While the navigation response is blocked (we're still inside the
          // `act` scope), the prefetched shell is already visible, with the
          // loading fallback in place of the runtime content.
          expect(await browser.elementById('page-content').text()).toBe(
            'Runtime APIs called after navigation()'
          )
          expect(await browser.elementById('navigation-content').text()).toBe(
            'Navigation content'
          )
          expect(await browser.elementById('runtime-loading').text()).toBe(
            'Loading runtime content...'
          )
        },
        // The runtime content streams in with the navigation response.
        { includes: 'Runtime content' }
      )
      expect(await browser.elementById('runtime-content').text()).toBe(
        'Runtime content'
      )
    })

    it('speculative: uses a static prefetch for a `prefetch={true}` link to a page that calls runtime APIs after navigation()', async () => {
      let page: Playwright.Page
      const browser = await next.browser('/', {
        beforePageLoad(p: Playwright.Page) {
          page = p
        },
      })
      const act = createRouterAct(page, { includeAppShellRequests: true })

      // The page reads cookies only after navigation(), so the static response
      // says a runtime request would have more content, but only past the
      // prefetch stage. A link that asks for the prefetch stage stops after the
      // static prefetch.
      await act(async () => {
        await browser
          .elementByCss(
            'input[data-prefetch="true"][data-link-accordion="/uses-runtime-after-navigation"]'
          )
          .click()
      }, [
        { includes: 'Navigation content', kind: 'static' },
        // No runtime request should fire.
        {
          includes: '',
          kind: 'runtime',
          block: 'reject',
        },
        // Runtime data should not be included.
        {
          includes: 'Runtime content',
          block: 'reject',
        },
      ])

      await act(
        async () => {
          await browser
            .elementByCss('a[href="/uses-runtime-after-navigation"]')
            .click()

          expect(await browser.elementById('navigation-content').text()).toBe(
            'Navigation content'
          )
          expect(await browser.elementById('runtime-loading').text()).toBe(
            'Loading runtime content...'
          )
        },
        // The runtime content streams in with the navigation response.
        { includes: 'Runtime content' }
      )
      expect(await browser.elementById('runtime-content').text()).toBe(
        'Runtime content'
      )
    })

    it('speculative: uses a runtime request for a `prefetch="navigation"` link to a page that calls runtime APIs after navigation()', async () => {
      let page: Playwright.Page
      const browser = await next.browser('/', {
        beforePageLoad(p: Playwright.Page) {
          page = p
        },
      })
      const act = createRouterAct(page, { includeAppShellRequests: true })

      // Same page as the previous test. The static prefetch is only cache
      // complete up to the prefetch stage, so a link that asks for the
      // navigation stage follows it with a runtime request. That request can
      // read cookies, so it includes the content that reads them after
      // navigation().
      await act(async () => {
        await browser
          .elementByCss(
            'input[data-prefetch="navigation"][data-link-accordion="/uses-runtime-after-navigation"]'
          )
          .click()
      }, [
        { includes: 'Navigation content', kind: 'static' },
        { includes: 'Runtime content', kind: 'runtime' },
      ])

      // Everything was prefetched, so the navigation needs no requests.
      await act(async () => {
        await browser
          .elementByCss('a[href="/uses-runtime-after-navigation"]')
          .click()
        expect(await browser.elementById('navigation-content').text()).toBe(
          'Navigation content'
        )
        expect(await browser.elementById('runtime-content').text()).toBe(
          'Runtime content'
        )
      }, 'no-requests')

      expect(await browser.elementById('runtime-content').text()).toBe(
        'Runtime content'
      )
    })
  })

  it('uses a static app shell for a partial segment that calls runtime APIs after prefetch()', async () => {
    let page: Playwright.Page
    const browser = await next.browser('/', {
      beforePageLoad(p: Playwright.Page) {
        page = p
      },
    })
    const act = createRouterAct(page, { includeAppShellRequests: true })

    await act(async () => {
      await browser
        .elementByCss(
          'input[data-prefetch="auto"][data-link-accordion="/uses-runtime-after-prefetch"]'
        )
        .click()
    }, [
      // Gating runtime data accesses after prefetch() means that the shell is static
      // even if the prefetch is not.
      { includes: 'Runtime APIs called after prefetch()', kind: 'static' },
      // No runtime request should happen.
      {
        includes: '',
        kind: 'runtime',
        block: 'reject',
      },
    ])

    // We should show the shell while navigating.
    await act(async () => {
      await browser
        .elementByCss('a[href="/uses-runtime-after-prefetch"]')
        .click()

      expect(await browser.elementById('page-content').text()).toBe(
        'Runtime APIs called after prefetch()'
      )
      // The static response has both the shell and the prefetch content, but
      // we only keep the shell. The full payload read runtime data (after
      // prefetch()), so it needs a runtime request, but its shell is cache
      // complete. A more complete entry wins over a deeper one, so the shell
      // replaces the full payload right away. That's fine. A link that asks
      // for more than the shell would replace the full payload with a runtime
      // prefetch anyway, and a shell link only needs the shell.
      //
      // TODO: When the full static payload needs runtime but its shell
      // doesn't, the client never keeps the full payload. collect-segment-data
      // should send only the shell in that case, with no extra bytes.
      expect(await browser.elementById('prefetch-loading').text()).toBe(
        'Loading prefetch content...'
      )
    }, [{ includes: 'Prefetch content' }, { includes: 'Runtime content' }])
  })

  it('speculative: uses a runtime prefetch for a partial segment that calls runtime APIs after prefetch()', async () => {
    let page: Playwright.Page
    const browser = await next.browser('/', {
      beforePageLoad(p: Playwright.Page) {
        page = p
      },
    })
    const act = createRouterAct(page, { includeAppShellRequests: true })

    await act(async () => {
      await browser
        .elementByCss(
          'input[data-prefetch="true"][data-link-accordion="/uses-runtime-after-prefetch"]'
        )
        .click()
    }, [
      // Gating runtime data accesses after prefetch() means that the shell is static
      // even if the prefetch is not.
      { includes: 'Runtime APIs called after prefetch()', kind: 'static' },
      // No runtime request should happen.
      {
        includes: 'Runtime content',
        kind: 'runtime',
      },
    ])

    // We should show the runtime prefetch while navigating.
    await act(
      async () => {
        await browser
          .elementByCss('a[href="/uses-runtime-after-prefetch"]')
          .click()

        expect(await browser.elementById('runtime-content').text()).toBe(
          'Runtime content'
        )
      },
      // The runtime prefetch is complete.
      'no-requests'
    )
  })
}
