import { isNextDeploy, type NextInstance } from 'e2e-utils'
import type * as Playwright from 'playwright'
import {
  createRouterAct,
  isActMissingResponseError,
  waitForSuccessfulISRFallbackRetry,
} from 'router-act'

export function testPrefetchStaticShellCacheEligibility(next: NextInstance) {
  describe('excluded caches', () => {
    it("uses a static shell when the page accesses a cache that's excluded from shells due to a short staletime", async () => {
      // Caches with `stale < MIN_SHELL_STALE` are excluded from shells.
      // They should not cause a page to use a runtime shell.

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
            'input[data-link-accordion="/excluded-caches/uses-non-shell-cache"]'
          )
          .click()
      }, [
        // The static request still includes the cache, because it's included
        // in the static prerender.
        {
          includes: 'Cache value',
          kind: 'static',
        },
      ])
    })

    it("uses a static shell when the page accesses a cache that's not prefetchable due to a short staletime", async () => {
      // Caches with `stale < MIN_PREFETCHABLE_STALE` are excluded from all prerenders.
      // They should not cause a page to use a runtime shell.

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
            'input[data-link-accordion="/excluded-caches/uses-non-prefetchable-cache"]'
          )
          .click()
      }, [
        // We should use a static request.
        {
          includes: 'Uses a cache that is excluded from all prerenders',
          kind: 'static',
        },
        // The static prerender should not include the cache.
        {
          includes: 'Cache value',
          block: 'reject',
        },
      ])
    })

    it("uses a runtime shell when the page accesses a cache that's excluded from static prerenders due to short expire", async () => {
      // Caches with `expire < MIN_PRERENDERABLE_EXPIRE` are excluded from
      // static prerenders, but included in runtime prerenders. If a page
      // uses one, it should use a runtime shell and access the cache.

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
            'input[data-link-accordion="/excluded-caches/uses-non-prerenderable-cache"]'
          )
          .click()
      }, [
        // We should use a runtime shell, and the cache should be included.
        {
          includes: 'Cache value',
          kind: 'runtime',
        },
      ])
    })
  })

  it('reuses the static App Shell across different param values of a dynamic route', async () => {
    let page: Playwright.Page
    const browser = await next.browser('/', {
      beforePageLoad(p: Playwright.Page) {
        page = p
      },
    })
    const act = createRouterAct(page, { includeAppShellRequests: true })

    // Reveal the LinkAccordion for /dynamic-param/one. Every URL of the
    // route is prerendered at build time and accesses no runtime data, so
    // the route tree prefetch carries the static-prefetch hint and the
    // Shell phase attempts static per-segment prefetches. The static
    // responses are sufficient, so no runtime request fires.
    await act(async () => {
      await browser
        .elementByCss('input[data-link-accordion="/dynamic-param/one"]')
        .click()
    }, [
      // The shell content arrives in a static per-segment response. The
      // response is the full prerender for this URL; the client extracts
      // the param-agnostic shell prefix and caches it at a key shared by
      // every param value of the route. (The response also carries this
      // URL's param content — a fully static prerender isn't truncated —
      // but that's incidental, so we don't assert on it.)
      { includes: 'Dynamic-param page shell text', kind: 'static' },
      // No runtime request fires — the static attempt was sufficient.
      {
        includes: 'Dynamic-param page shell text',
        kind: 'runtime',
        block: 'reject',
      },
    ])

    // Reveal the LinkAccordion for /dynamic-param/two — a different param
    // value of the same route. Everything this prefetch needs is already
    // cached: the App Shell entries cached by the previous prefetch are
    // param-agnostic, so they're cache hits for this URL too, and the
    // earlier route tree prefetch also taught the client the route's shape
    // and its statically-known param values, so even the target route is
    // constructed locally. And because the route is non-eager, the per-URL
    // content is left for the navigation-time dynamic request. So no request
    // of any kind fires — in particular, nothing re-fetches the shared
    // shell content.
    await act(async () => {
      await browser
        .elementByCss('input[data-link-accordion="/dynamic-param/two"]')
        .click()
    }, 'no-requests')

    // Navigate to /dynamic-param/two. The App Shell reused from the other
    // param's prefetch renders instantly, before the navigation response
    // arrives; the param content streams in with the navigation response.
    await act(
      async () => {
        await browser.elementByCss('a[href="/dynamic-param/two"]').click()

        // While the navigation response is blocked (we're still inside the
        // `act` scope), the reused shell is already visible, with the
        // loading fallback in place of the param content and content
        // behind navigation()
        expect(await browser.elementById('page-content').text()).toBe(
          'Dynamic-param page shell text'
        )
        expect(await browser.elementById('slug-loading').text()).toBe(
          'Loading param content...'
        )
        expect(await browser.elementById('navigation-loading').text()).toBe(
          'Loading navigation content...'
        )
        expect(await browser.elementById('prefetch-loading').text()).toBe(
          'Loading prefetch content...'
        )
      },
      // The param content arrives with the navigation response.
      { includes: 'Dynamic param content: two' }
    )
    expect(await browser.elementById('slug-content').text()).toBe(
      'Dynamic param content: two'
    )
  })

  it('speculative: prefetch={true} prefetches a fully static page using static requests', async () => {
    let page: Playwright.Page
    const browser = await next.browser('/', {
      beforePageLoad(p: Playwright.Page) {
        page = p
      },
    })
    const act = createRouterAct(page, { includeAppShellRequests: true })

    // Reveal the prefetch={true} LinkAccordion for /speculative-static.
    // The route is fully static, so prefetching the shell with a static request is enough.
    await act(async () => {
      await browser
        .elementByCss('input[data-link-accordion="/speculative-static"]')
        .click()
    }, [
      // The page content arrives in a static per-segment response...
      { includes: 'Speculative-static page content', kind: 'static' },
      // ...and must NOT arrive in a runtime prefetch response.
      {
        includes: 'Speculative-static page content',
        kind: 'runtime',
        block: 'reject',
      },
    ])

    // Navigate to the prefetched route. Everything was cached by the static
    // prefetch, so the navigation completes without any requests.
    await act(async () => {
      await browser.elementByCss('a[href="/speculative-static"]').click()
      expect(await browser.elementById('page-content').text()).toBe(
        'Speculative-static page content'
      )
    }, 'no-requests')
  })

  it('speculative: uses a runtime shell shell and a runtime prefetch when the page reads cookies', async () => {
    let page: Playwright.Page
    const browser = await next.browser('/', {
      beforePageLoad(p: Playwright.Page) {
        page = p
      },
    })
    const act = createRouterAct(page, { includeAppShellRequests: true })

    // Reveal the prefetch={true} LinkAccordion for /speculative-cookies.
    // The page reads cookies, so both the shell and the prefetch should use a
    // runtime request.
    await act(async () => {
      await browser
        .elementByCss('input[data-link-accordion="/speculative-cookies"]')
        .click()
    }, [
      // 1. Runtime shell (includes cookies)
      { includes: 'Speculative-cookies cookie: none', kind: 'runtime' },
      // 2. Runtime prefetch (includes cookies and search params)
      { includes: 'Search params count: 0', kind: 'runtime' },
      // No static requests.
      {
        includes: 'Speculative-cookies page shell text',
        kind: 'static',
        block: 'reject',
      },
    ])
  })

  it('speculative: attempts static prefetch for each param value', async () => {
    let page: Playwright.Page
    const browser = await next.browser('/', {
      beforePageLoad(p: Playwright.Page) {
        page = p
      },
    })
    const act = createRouterAct(page, { includeAppShellRequests: true })

    // The page does not use runtime data, so it should only use
    // static requests for prefetching.

    // Reveal a prefetch-true link to param value 'one'.
    await act(async () => {
      await browser
        .elementByCss(
          'input[data-link-accordion="/speculative-static-param/one"]'
        )
        .click()
    }, [
      // Static prefetch
      { includes: 'Slug: one', kind: 'static' },

      // No runtime requests
      {
        includes: '',
        kind: 'runtime',
        block: 'reject',
      },
    ])

    // Reveal a prefetch-true link to param value 'two'.
    // We have a runtime-tier shell from the first request, but we still
    // need to do a prefetch.
    await act(async () => {
      await browser
        .elementByCss(
          'input[data-link-accordion="/speculative-static-param/two"]'
        )
        .click()
    }, [
      // Static prefetch
      { includes: 'Slug: two', kind: 'static' },

      // No runtime requests
      {
        includes: '',
        kind: 'runtime',
        block: 'reject',
      },
    ])
  })
}

export function testPrefetchStaticShellEnsureStatic(next: NextInstance) {
  describe('ensureStatic', () => {
    describe('ensureStatic = false', () => {
      it('uses a runtime shell for a page that uses cookies', async () => {
        let page: Playwright.Page
        const browser = await next.browser('/', {
          beforePageLoad(p: Playwright.Page) {
            page = p
          },
        })
        const act = createRouterAct(page, { includeAppShellRequests: true })

        // Reveal the link to the page.
        // The page has `ensureStatic = false`, and uses cookies (with no other dynamic holes).
        // It should use a runtime shell.
        await act(async () => {
          await browser
            .elementByCss(
              'input[data-link-accordion="/ensure-static/false/uses-cookies"]'
            )
            .click()
        }, [
          // Cookies are included in the runtime shell.
          { includes: 'cookie-content', kind: 'runtime' },
          // No static request.
          {
            includes: 'Cookies page shell text',
            kind: 'static',
            block: 'reject',
          },
        ])

        // The shell is complete, so navigating should not require any extra requests.
        await act(
          () =>
            browser
              .elementByCss('a[href="/ensure-static/false/uses-cookies"]')
              .click(),
          'no-requests'
        )
      })
    })

    describe('ensureStatic = "shell"', () => {
      it('uses a static shell for a page that uses cookies`', async () => {
        let page: Playwright.Page
        const browser = await next.browser('/', {
          beforePageLoad(p: Playwright.Page) {
            page = p
          },
        })
        const act = createRouterAct(page, { includeAppShellRequests: true })

        // Reveal a prefetch-auto link to the page.
        // The page has `ensureStatic = "shell"`, and uses cookies.
        // It should use a static prefetch.
        await act(async () => {
          await browser
            .elementByCss(
              'input[data-prefetch="auto"][data-link-accordion="/ensure-static/shell/uses-cookies"]'
            )
            .click()
        }, [
          // Static prefetch (for the shell)
          {
            includes: 'Cookies page shell text',
            kind: 'static',
          },
          // No runtime requests
          {
            includes: 'Cookies page shell text',
            kind: 'runtime',
            block: 'reject',
          },
        ])

        // The shell has a dynamic hole from `cookies()`, so navigating should spawn an
        // extra request to fill it in.
        await act(
          () =>
            browser
              .elementByCss('a[href="/ensure-static/shell/uses-cookies"]')
              .click(),
          [{ includes: 'cookie-content' }]
        )
      })

      it('uses a static shell and a runtime prefetch for a `prefetch={true}` link to a page that uses cookies`', async () => {
        let page: Playwright.Page
        const browser = await next.browser('/', {
          beforePageLoad(p: Playwright.Page) {
            page = p
          },
        })
        const act = createRouterAct(page, { includeAppShellRequests: true })

        // Reveal a prefetch-true link to the page.
        // The page has `ensureStatic = "shell"`, and uses cookies.
        // It should use a static prefetch, and a runtime shell.
        await act(async () => {
          await browser
            .elementByCss(
              'input[data-prefetch="true"][data-link-accordion="/ensure-static/shell/uses-cookies"]'
            )
            .click()
        }, [
          // Static prefetch (for the shell)
          {
            includes: 'Cookies page shell text',
            kind: 'static',
          },
          // Runtime prefetch
          {
            includes: 'cookie-content',
            kind: 'runtime',
          },
        ])

        // The shell was partial, but the prefetch is complete, so we should not need any requests to navigate.
        await act(
          () =>
            browser
              .elementByCss('a[href="/ensure-static/shell/uses-cookies"]')
              .click(),
          'no-requests'
        )
      })

      it('uses a runtime request for a `prefetch="navigation` link to a page that uses cookies`', async () => {
        let page: Playwright.Page
        const browser = await next.browser('/', {
          beforePageLoad(p: Playwright.Page) {
            page = p
          },
        })
        const act = createRouterAct(page, { includeAppShellRequests: true })

        // Reveal a prefetch-navigation link to the page.
        // The page has `ensureStatic = "shell"`, and uses cookies.
        // It should use a static prefetch, and a runtime navigation.
        await act(async () => {
          await browser
            .elementByCss(
              'input[data-prefetch="navigation"][data-link-accordion="/ensure-static/shell/uses-cookies"]'
            )
            .click()
        }, [
          // Static shell
          {
            includes: 'Cookies page shell text',
            kind: 'static',
          },
          // Runtime navigation
          {
            includes: 'cookie-content',
            kind: 'runtime',
          },
        ])

        // The shell was partial, but the navigation is complete, so we should not need any requests to navigate.
        await act(
          () =>
            browser
              .elementByCss('a[href="/ensure-static/shell/uses-cookies"]')
              .click(),
          'no-requests'
        )
      })
    })

    describe('ensureStatic = "prefetch"', () => {
      it('uses a static request for a link to a page that uses cookies', async () => {
        let page: Playwright.Page
        const browser = await next.browser('/', {
          beforePageLoad(p: Playwright.Page) {
            page = p
          },
        })
        const act = createRouterAct(page, { includeAppShellRequests: true })

        // Reveal a prefetch-auto link to the page.
        // The page has `ensureStatic = "prefetch"`, and uses cookies (with no other dynamic holes).
        // It should use a static prefetch.
        await act(async () => {
          await browser
            .elementByCss(
              'input[data-prefetch="auto"][data-link-accordion="/ensure-static/prefetch/uses-cookies"]'
            )
            .click()
        }, [
          // Static prefetch
          {
            includes: 'Cookies page shell text',
            kind: 'static',
          },
          // No runtime requests.
          { includes: 'cookie-content', kind: 'runtime', block: 'reject' },
        ])

        // The prefetch has a dynamic hole from `cookies()`, so navigating should spawn an
        // extra request to fill it in.
        await act(
          () =>
            browser
              .elementByCss('a[href="/ensure-static/prefetch/uses-cookies"]')
              .click(),
          [{ includes: 'cookie-content' }]
        )
      })

      it('uses a static request for a `prefetch={true}` link to a page that uses cookies', async () => {
        let page: Playwright.Page
        const browser = await next.browser('/', {
          beforePageLoad(p: Playwright.Page) {
            page = p
          },
        })
        const act = createRouterAct(page, { includeAppShellRequests: true })

        // Reveal a prefetch-true link to the page.
        // The page has `ensureStatic = "prefetch"`, and uses cookies (with no other dynamic holes).
        // It should use a static prefetch.
        await act(async () => {
          await browser
            .elementByCss(
              'input[data-prefetch="true"][data-link-accordion="/ensure-static/prefetch/uses-cookies"]'
            )
            .click()
        }, [
          // Static prefetch
          {
            includes: 'Cookies page shell text',
            kind: 'static',
          },
          // No runtime requests.
          { includes: 'cookie-content', kind: 'runtime', block: 'reject' },
        ])

        // The prefetch has a dynamic hole from `cookies()`, so navigating should spawn an
        // extra request to fill it in.
        await act(
          () =>
            browser
              .elementByCss('a[href="/ensure-static/prefetch/uses-cookies"]')
              .click(),
          [{ includes: 'cookie-content' }]
        )
      })

      it('uses a runtime request for a `prefetch="navigation"` link to a page that uses cookies', async () => {
        let page: Playwright.Page
        const browser = await next.browser('/', {
          beforePageLoad(p: Playwright.Page) {
            page = p
          },
        })
        const act = createRouterAct(page, { includeAppShellRequests: true })

        // Reveal a prefetch-navigation link to the page.
        // The page has `ensureStatic = "prefetch"`, and uses cookies (with no other dynamic holes).
        // It should use a static shell and a runtime navigation.
        await act(async () => {
          await browser
            .elementByCss(
              'input[data-prefetch="navigation"][data-link-accordion="/ensure-static/prefetch/uses-cookies"]'
            )
            .click()
        }, [
          // Static shell
          {
            includes: 'Cookies page shell text',
            kind: 'static',
          },
          // Navigation request
          { includes: 'cookie-content', kind: 'runtime' },
        ])

        // The navigation stage is cache-complete.
        await act(
          () =>
            browser
              .elementByCss('a[href="/ensure-static/prefetch/uses-cookies"]')
              .click(),
          'no-requests'
        )
      })
    })

    describe('ensureStatic = "navigation"', () => {
      // NOTE: "navigation" can't use IO, so we use params instead.
      it('uses a static request for a link to a page that uses static params', async () => {
        let page: Playwright.Page
        const browser = await next.browser('/', {
          beforePageLoad(p: Playwright.Page) {
            page = p
          },
        })
        const act = createRouterAct(page, { includeAppShellRequests: true })

        const slug = 'prerendered-1'
        const href = `/ensure-static/navigation/${slug}`

        // Reveal a prefetch-auto link to the page.
        // The page has `ensureStatic = "navigation"`, and uses params.
        // It should use a static prefetch.
        await act(async () => {
          await browser
            .elementByCss(
              `input[data-prefetch="auto"][data-link-accordion="${href}"]`
            )
            .click()
        }, [
          // Static prefetch
          {
            includes: `Slug: ${slug}`,
            kind: 'static',
          },
          // No runtime requests.
          { includes: '', kind: 'runtime', block: 'reject' },
        ])

        // The prefetch is complete, because the page is required to be fully-static.
        await act(
          () => browser.elementByCss(`a[href="${href}"]`).click(),
          'no-requests'
        )
        expect(await browser.elementById('slug').text()).toBe(`Slug: ${slug}`)
      })

      it('uses a static request for a `prefetch={true}` link to a page that uses static params', async () => {
        let page: Playwright.Page
        const browser = await next.browser('/', {
          beforePageLoad(p: Playwright.Page) {
            page = p
          },
        })
        const act = createRouterAct(page, { includeAppShellRequests: true })

        const slug = 'prerendered-1'
        const href = `/ensure-static/navigation/${slug}`

        // Reveal a prefetch-true link to the page.
        // The page has `ensureStatic = "navigation"`, and uses params.
        // It should use a static prefetch.
        await act(async () => {
          await browser
            .elementByCss(
              `input[data-prefetch="true"][data-link-accordion="${href}"]`
            )
            .click()
        }, [
          // Static prefetch
          {
            includes: `Slug: ${slug}`,
            kind: 'static',
          },
          // No runtime requests.
          { includes: '', kind: 'runtime', block: 'reject' },
        ])

        // The prefetch is complete, because the page is required to be fully-static.
        await act(
          () => browser.elementByCss(`a[href="${href}"]`).click(),
          'no-requests'
        )
        expect(await browser.elementById('slug').text()).toBe(`Slug: ${slug}`)
      })

      it('uses a static request for a `prefetch="navigation"` link to a page that uses static params', async () => {
        let page: Playwright.Page
        const browser = await next.browser('/', {
          beforePageLoad(p: Playwright.Page) {
            page = p
          },
        })
        const act = createRouterAct(page, { includeAppShellRequests: true })

        const slug = 'prerendered-1'
        const href = `/ensure-static/navigation/${slug}`

        // Reveal a prefetch-true link to the page.
        // The page has `ensureStatic = "navigation"`, and uses params.
        // It should use a static prefetch.
        await act(async () => {
          await browser
            .elementByCss(
              `input[data-prefetch="navigation"][data-link-accordion="${href}"]`
            )
            .click()
        }, [
          // Static prefetch
          {
            includes: `Slug: ${slug}`,
            kind: 'static',
          },
          // No runtime requests.
          { includes: '', kind: 'runtime', block: 'reject' },
        ])

        // The prefetch is complete, because the page is required to be fully-static.
        await act(
          () => browser.elementByCss(`a[href="${href}"]`).click(),
          'no-requests'
        )
        expect(await browser.elementById('slug').text()).toBe(`Slug: ${slug}`)
      })

      it('uses a static request for a `prefetch={true}` link to a page that uses static params and was not prerendered', async () => {
        let page: Playwright.Page
        const browser = await next.browser('/', {
          beforePageLoad(p: Playwright.Page) {
            page = p
          },
        })
        const act = createRouterAct(page, { includeAppShellRequests: true })

        const slug = 'not-prerendered-1'
        const href = `/ensure-static/navigation/${slug}`

        // Reveal a prefetch-true link to the page.
        // The page has `ensureStatic = "navigation"`, and uses params.
        // This param was not prerendered at build, but we should not serve an ISR fallback,
        // because `ensureStatic = "navigation"` requires prerenders to be blocking.
        // It should use a static prefetch.
        if (isNextDeploy) {
          // TODO(ensure-static): In deploy, we apparently serve an ISR fallback for RSC prefetches
          // even though the route is configured as blocking.
          // The client router should retry the request.
          try {
            await act(async () => {
              await browser
                .elementByCss(
                  `input[data-prefetch="true"][data-link-accordion="${href}"]`
                )
                .click()
            }, [
              // Static prefetch
              {
                includes: `Slug: ${slug}`,
                kind: 'static',
              },
              // No runtime requests (e.g. runtime follow-up due to ISR fallback)
              { includes: '', kind: 'runtime', block: 'reject' },
            ])
          } catch (err) {
            // We might not get the slug in the initial request.
            if (isActMissingResponseError(err, `Slug: ${slug}`)) {
              console.error(
                'initial link reveal failed (likely an ISR fallback)',
                err
              )
              await waitForSuccessfulISRFallbackRetry(act, {
                includes: `Slug: ${slug}`,
                kind: 'static',
              })
            } else {
              throw err
            }
          }
        } else {
          await act(async () => {
            await browser
              .elementByCss(
                `input[data-prefetch="true"][data-link-accordion="${href}"]`
              )
              .click()
          }, [
            // Static prefetch
            {
              includes: `Slug: ${slug}`,
              kind: 'static',
            },
            // No runtime requests (e.g. runtime follow-up due to ISR fallback)
            { includes: '', kind: 'runtime', block: 'reject' },
          ])
        }

        // The prefetch is complete, because the page is required to be fully-static.
        await act(
          () => browser.elementByCss(`a[href="${href}"]`).click(),
          'no-requests'
        )
        expect(await browser.elementById('slug').text()).toBe(`Slug: ${slug}`)
      })

      it('uses a static request for a `prefetch="navigation"` link to a page that uses static params and was not prerendered', async () => {
        let page: Playwright.Page
        const browser = await next.browser('/', {
          beforePageLoad(p: Playwright.Page) {
            page = p
          },
        })
        const act = createRouterAct(page, { includeAppShellRequests: true })

        const slug = 'not-prerendered-2'
        const href = `/ensure-static/navigation/${slug}`

        // Reveal a prefetch-navigation link to the page.
        // The page has `ensureStatic = "navigation"`, and uses params.
        // This param was not prerendered at build, but we should not serve an ISR fallback,
        // because `ensureStatic = "navigation"` requires prerenders to be blocking.
        // It should use a static navigation.
        if (isNextDeploy) {
          // TODO(ensure-static): In deploy, we apparently serve an ISR fallback for RSC prefetches
          // even though the route is configured as blocking.
          // The client router should retry the request.
          try {
            await act(async () => {
              await browser
                .elementByCss(
                  `input[data-prefetch="navigation"][data-link-accordion="${href}"]`
                )
                .click()
            }, [
              // Static prefetch
              {
                includes: `Slug: ${slug}`,
                kind: 'static',
              },
              // No runtime requests (e.g. runtime follow-up due to ISR fallback)
              { includes: '', kind: 'runtime', block: 'reject' },
            ])
          } catch (err) {
            // We might not get the slug in the initial request.
            if (isActMissingResponseError(err, `Slug: ${slug}`)) {
              console.error(
                'initial link reveal failed (likely an ISR fallback)',
                err
              )
              await waitForSuccessfulISRFallbackRetry(act, {
                includes: `Slug: ${slug}`,
                kind: 'static',
              })
            } else {
              throw err
            }
          }
        } else {
          await act(async () => {
            await browser
              .elementByCss(
                `input[data-prefetch="navigation"][data-link-accordion="${href}"]`
              )
              .click()
          }, [
            // Static prefetch
            {
              includes: `Slug: ${slug}`,
              kind: 'static',
            },
            // No runtime requests (e.g. runtime follow-up due to ISR fallback)
            { includes: '', kind: 'runtime', block: 'reject' },
          ])
        }

        // The prefetch is complete, because the page is required to be fully-static.
        await act(
          () => browser.elementByCss(`a[href="${href}"]`).click(),
          'no-requests'
        )
        expect(await browser.elementById('slug').text()).toBe(`Slug: ${slug}`)
      })
    })
  })
}
