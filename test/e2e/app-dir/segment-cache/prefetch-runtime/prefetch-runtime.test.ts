import type * as Playwright from 'playwright'
import { createRouterAct } from 'router-act'
import {
  defer,
  registerCacheAndErrorTests,
  setupRuntimePrefetch,
} from '../prefetch-runtime-helpers'

describe('runtime prefetching', () => {
  const context = setupRuntimePrefetch(__dirname)
  const { next, isNextDev, isNextDeploy } = context
  if (isNextDev) {
    it('is skipped', () => {})
    return
  }

  describe.each([
    {
      description: 'in a page',
      prefix: 'in-page',
    },
    {
      description: 'in a private cache',
      prefix: 'in-private-cache',
    },
    {
      description: 'passed to a public cache',
      prefix: 'passed-to-public-cache',
    },
  ])('$description', ({ prefix }) => {
    it('includes dynamic params, but not dynamic content', async () => {
      let page: Playwright.Page
      const browser = await next.browser('/', {
        beforePageLoad(p: Playwright.Page) {
          page = p
        },
      })
      const act = createRouterAct(page, { includeAppShellRequests: true })

      // Reveal the link to trigger a runtime prefetch for one value of the dynamic param
      await act(async () => {
        const linkToggle = await browser.elementByCss(
          `input[data-link-accordion="/${prefix}/dynamic-params/123"]`
        )
        await linkToggle.click()
      }, [
        // Should allow reading dynamic params
        {
          includes: 'Param: 123',
          kind: 'runtime',
        },
        // Should not prefetch the dynamic content
        {
          includes: 'Dynamic content',
          block: 'reject',
        },
      ])

      // Reveal the link to trigger a runtime prefetch for a different value of the dynamic param
      await act(async () => {
        const linkToggle = await browser.elementByCss(
          `input[data-link-accordion="/${prefix}/dynamic-params/456"]`
        )
        await linkToggle.click()
      }, [
        // Should allow reading dynamic params
        {
          includes: 'Param: 456',
          kind: 'runtime',
        },
        // Should not prefetch the dynamic content
        {
          includes: 'Dynamic content',
          block: 'reject',
        },
      ])

      // Navigate to the page
      await act(async () => {
        await act(
          async () => {
            await browser
              .elementByCss(`a[href="/${prefix}/dynamic-params/123"]`)
              .click()
          },
          {
            // Temporarily block the navigation request.
            // The runtime-prefetched parts of the tree should be visible before it finishes.
            includes: 'Dynamic content',
            block: true,
          }
        )
        expect(await browser.elementById('param-value').text()).toEqual(
          'Param: 123'
        )
      })
      // After navigating, we should see both the parts that we prefetched and dynamic content.
      expect(await browser.elementById('param-value').text()).toEqual(
        'Param: 123'
      )
      expect(await browser.elementById('dynamic-content').text()).toEqual(
        'Dynamic content'
      )

      await browser.back()

      // Navigate to the other page
      await act(async () => {
        await act(
          async () => {
            await browser
              .elementByCss(`a[href="/${prefix}/dynamic-params/456"]`)
              .click()
          },
          {
            // Temporarily block the navigation request.
            // The runtime-prefetched parts of the tree should be visible before it finishes.
            includes: 'Dynamic content',
            block: true,
          }
        )
        expect(await browser.elementById('param-value').text()).toEqual(
          'Param: 456'
        )
      })
      // After navigating, we should see both the parts that we prefetched and dynamic content.
      expect(await browser.elementById('param-value').text()).toEqual(
        'Param: 456'
      )
      expect(await browser.elementById('dynamic-content').text()).toEqual(
        'Dynamic content'
      )
    })

    it('includes root params, but not dynamic content', async () => {
      let page: Playwright.Page
      const browser = await next.browser('/with-root-param/en', {
        beforePageLoad(p: Playwright.Page) {
          page = p
        },
      })
      const act = createRouterAct(page, { includeAppShellRequests: true })

      // Reveal the link to trigger a runtime prefetch for one value of the root param
      await act(async () => {
        const linkToggle = await browser.elementByCss(
          `input[data-link-accordion="/with-root-param/en/${prefix}/root-params"]`
        )
        await linkToggle.click()
      }, [
        // Should allow reading root params
        // Shell
        {
          includes: 'Lang: en',
          kind: 'runtime',
        },
        // Prefetch
        {
          includes: 'Lang (in prefetch): en',
          kind: 'runtime',
        },
        // Should not prefetch the dynamic content
        {
          includes: 'Dynamic content',
          block: 'reject',
        },
      ])

      // TODO(runtime-ppr) - visiting root params that weren't in generateStaticParams errors when deployed
      if (!isNextDeploy) {
        // Reveal the link to trigger a runtime prefetch for a different value of the root param
        await act(async () => {
          const linkToggle = await browser.elementByCss(
            `input[data-link-accordion="/with-root-param/de/${prefix}/root-params"]`
          )
          await linkToggle.click()
        }, [
          // Should allow reading root params
          // Shell
          {
            includes: 'Lang: de',
            kind: 'runtime',
          },
          // Prefetch
          {
            includes: 'Lang (in prefetch): de',
            kind: 'runtime',
          },
          // Should not prefetch the dynamic content
          {
            includes: 'Dynamic content',
            block: 'reject',
          },
        ])
      }

      // Navigate to the first page
      await act(async () => {
        await act(
          async () => {
            await browser
              .elementByCss(
                `a[href="/with-root-param/en/${prefix}/root-params"]`
              )
              .click()
          },
          {
            // Temporarily block the navigation request.
            // The runtime-prefetched parts of the tree should be visible before it finishes.
            includes: 'Dynamic content',
            block: true,
          }
        )
        expect(await browser.elementById('root-param-value').text()).toEqual(
          'Lang: en'
        )
      })
      // After navigating, we should see both the parts that we prefetched and dynamic content.
      expect(await browser.elementById('root-param-value').text()).toEqual(
        'Lang: en'
      )
      expect(await browser.elementById('dynamic-content').text()).toEqual(
        'Dynamic content'
      )

      // TODO(runtime-ppr) - visiting root params that weren't in generateStaticParams errors when deployed
      if (!isNextDeploy) {
        await browser.back()

        // Navigate to the other page
        await act(async () => {
          await act(
            async () => {
              await browser
                .elementByCss(
                  `a[href="/with-root-param/de/${prefix}/root-params"]`
                )
                .click()
            },
            {
              // Temporarily block the navigation request.
              // The runtime-prefetched parts of the tree should be visible before it finishes.
              includes: 'Dynamic content',
              block: true,
            }
          )
          expect(await browser.elementById('root-param-value').text()).toEqual(
            'Lang: de'
          )
        })
        // After navigating, we should see both the parts that we prefetched and dynamic content.
        expect(await browser.elementById('root-param-value').text()).toEqual(
          'Lang: de'
        )
        expect(await browser.elementById('dynamic-content').text()).toEqual(
          'Dynamic content'
        )
      }
    })

    it('includes search params, but not dynamic content', async () => {
      let page: Playwright.Page
      const browser = await next.browser('/', {
        beforePageLoad(p: Playwright.Page) {
          page = p
        },
      })
      const act = createRouterAct(page, { includeAppShellRequests: true })

      // Reveal the link to trigger a runtime prefetch for one value of the search param
      await act(async () => {
        const linkToggle = await browser.elementByCss(
          `input[data-link-accordion="/${prefix}/search-params?searchParam=123"]`
        )
        await linkToggle.click()
      }, [
        // Should allow reading search params
        // Shell
        {
          includes: 'This page uses search params',
          kind: 'runtime',
        },
        // Prefetch
        {
          includes: 'Search param: 123',
          kind: 'runtime',
        },
        // Should not prefetch the dynamic content
        {
          includes: 'Dynamic content',
          block: 'reject',
        },
      ])

      // Reveal the link to trigger a runtime prefetch for a different value of the search param
      await act(async () => {
        const linkToggle = await browser.elementByCss(
          `input[data-link-accordion="/${prefix}/search-params?searchParam=456"]`
        )
        await linkToggle.click()
      }, [
        // Should allow reading search params
        {
          includes: 'Search param: 456',
          kind: 'runtime',
        },
        // Should not prefetch the dynamic content
        {
          includes: 'Dynamic content',
          block: 'reject',
        },
      ])

      // Navigate to the page
      await act(async () => {
        await act(
          async () => {
            await browser
              .elementByCss(
                `a[href="/${prefix}/search-params?searchParam=123"]`
              )
              .click()
          },
          {
            // Temporarily block the navigation request.
            // The runtime-prefetched parts of the tree should be visible before it finishes.
            includes: 'Dynamic content',
            block: true,
          }
        )
        expect(await browser.elementById('search-param-value').text()).toEqual(
          'Search param: 123'
        )
      })
      // After navigating, we should see both the parts that we prefetched and dynamic content.
      expect(await browser.elementById('search-param-value').text()).toEqual(
        'Search param: 123'
      )
      expect(await browser.elementById('dynamic-content').text()).toEqual(
        'Dynamic content'
      )

      await browser.back()

      // Navigate to the other page
      await act(
        async () => {
          await browser
            .elementByCss(`a[href="/${prefix}/search-params?searchParam=456"]`)
            .click()
        },
        {
          // Now the dynamic content should be fetched
          includes: 'Dynamic content',
        }
      )
      expect(await browser.elementById('search-param-value').text()).toEqual(
        'Search param: 456'
      )
      expect(await browser.elementById('dynamic-content').text()).toEqual(
        'Dynamic content'
      )
    })

    it('includes headers, but not dynamic content', async () => {
      let page: Playwright.Page
      const browser = await next.browser('/', {
        beforePageLoad(p: Playwright.Page) {
          page = p
        },
      })
      const act = createRouterAct(page, { includeAppShellRequests: true })

      // Reveal the link to trigger a runtime prefetch for one value of the search param
      await act(async () => {
        const linkToggle = await browser.elementByCss(
          `input[data-link-accordion="/${prefix}/headers"]`
        )
        await linkToggle.click()
      }, [
        // Should allow reading headers
        // Shell
        {
          includes: 'Header: present',
          kind: 'runtime',
        },
        // Prefetch
        {
          includes: 'Header: present',
          kind: 'runtime',
        },
        // Should not prefetch the dynamic content
        {
          includes: 'Dynamic content',
          block: 'reject',
        },
      ])

      // Navigate to the page
      await act(async () => {
        await act(
          async () => {
            await browser.elementByCss(`a[href="/${prefix}/headers"]`).click()
          },
          {
            // Temporarily block the navigation request.
            // The runtime-prefetched parts of the tree should be visible before it finishes.
            includes: 'Dynamic content',
            block: true,
          }
        )
        expect(await browser.elementById('header-value').text()).toEqual(
          'Header: present'
        )
      })
      // After navigating, we should see both the parts that we prefetched and dynamic content.
      expect(await browser.elementById('header-value').text()).toEqual(
        'Header: present'
      )
      expect(await browser.elementById('dynamic-content').text()).toEqual(
        'Dynamic content'
      )
    })

    it('includes cookies, but not dynamic content', async () => {
      const cookiePath = `/${prefix}/cookies`
      let page: Playwright.Page
      const browser = await next.browser('/cookie-hub', {
        beforePageLoad(p: Playwright.Page) {
          page = p
        },
      })
      // Clear cookies after the test. This currently doesn't happen automatically.
      await using _ = defer(() => browser.deleteCookies())

      const act = createRouterAct(page, { includeAppShellRequests: true })

      await browser.addCookie({ name: 'testCookie', value: 'initialValue' })

      // Reveal the link to trigger a runtime prefetch for the initial cookie value
      await act(async () => {
        const linkToggle = await browser.elementByCss(
          `input[data-link-accordion="${cookiePath}"]`
        )
        await linkToggle.click()
      }, [
        // Should allow reading cookies
        // Shell
        {
          includes: 'Cookie: initialValue',
          kind: 'runtime',
        },
        // Prefetch
        {
          includes: 'Cookie: initialValue',
          kind: 'runtime',
        },
        // Should not prefetch the dynamic content
        {
          includes: 'Dynamic content',
          block: 'reject',
        },
      ])

      // Navigate to the page
      await act(async () => {
        await act(
          async () => {
            await browser.elementByCss(`a[href="${cookiePath}"]`).click()
          },
          {
            // Temporarily block the navigation request.
            // The runtime-prefetched parts of the tree should be visible before it finishes.
            includes: 'Dynamic content',
            block: true,
          }
        )
        expect(await browser.elementById('cookie-value').text()).toEqual(
          'Cookie: initialValue'
        )
      })
      // After navigating, we should see both the parts that we prefetched and dynamic content.
      expect(await browser.elementById('cookie-value').text()).toEqual(
        'Cookie: initialValue'
      )
      expect(await browser.elementById('dynamic-content').text()).toEqual(
        'Dynamic content'
      )

      // Update the cookie via a server action.
      // This should cause the client cache to be dropped,
      // so the page should get prefetched again when the link becomes visible
      await browser.elementByCss('input[name="cookie"]').type('updatedValue')
      await act(async () => {
        await browser.elementByCss('[type="submit"]').click()
      })
      await page
        .locator('#cookie-value', { hasText: 'Cookie: updatedValue' })
        .waitFor()

      // Navigate to a fresh hub so the cookie link starts hidden.
      await act(async () => {
        await browser.elementByCss('header a[href="/"]').click()
      })

      await act(async () => {
        const linkToggle = await browser.elementByCss(
          `input[data-link-accordion="${cookiePath}"]`
        )
        // Revalidation can defer prefetching. Wait for the request to start
        // before letting act settle the refreshed prefetch responses.
        await Promise.all([
          page.waitForRequest(
            (request) =>
              request.method() === 'GET' &&
              new URL(request.url()).pathname === cookiePath
          ),
          linkToggle.click(),
        ])
      }, [
        { includes: 'Cookie: updatedValue', kind: 'runtime' },
        { includes: 'Cookie: updatedValue', kind: 'runtime' },
        { includes: 'Dynamic content', block: 'reject' },
      ])

      // Navigate to the page
      await act(async () => {
        await act(
          async () => {
            await browser.elementByCss(`a[href="${cookiePath}"]`).click()
          },
          {
            includes: 'Dynamic content',
            block: true,
          }
        )
        expect(await browser.elementById('cookie-value').text()).toEqual(
          'Cookie: updatedValue'
        )
      })

      expect(await browser.elementById('cookie-value').text()).toEqual(
        'Cookie: updatedValue'
      )
      expect(await browser.elementById('dynamic-content').text()).toEqual(
        'Dynamic content'
      )
    })

    it('can completely prefetch a page that uses cookies and no uncached IO', async () => {
      let page: Playwright.Page
      const browser = await next.browser('/', {
        beforePageLoad(p: Playwright.Page) {
          page = p
        },
      })
      // Clear cookies after the test. This currently doesn't happen automatically.
      await using _ = defer(() => browser.deleteCookies())

      const act = createRouterAct(page, { includeAppShellRequests: true })

      await browser.addCookie({ name: 'testCookie', value: 'initialValue' })

      // Reveal the link.
      // We won't actually perform a runtime prefetch, because the request is
      // satisfied by the app shell.
      await act(async () => {
        const linkToggle = await browser.elementByCss(
          `input[data-link-accordion="/${prefix}/cookies-only"]`
        )
        await linkToggle.click()
      }, [
        // Should allow reading cookies in the app shell
        // Shell
        {
          includes: 'Cookie: initialValue',
          kind: 'runtime',
        },
      ])

      // Navigate to the page.
      await act(
        async () => {
          await browser
            .elementByCss(`a[href="/${prefix}/cookies-only"]`)
            .click()
        },
        // The page doesn't use any other IO, so we prefetched it completely, and shouldn't issue any more requests.
        'no-requests'
      )
      expect(await browser.elementById('cookie-value').text()).toEqual(
        'Cookie: initialValue'
      )
    })
  })

  // Keep deploy exclusions keyed to the original test file.
  if (isNextDeploy) registerCacheAndErrorTests(context)
})
