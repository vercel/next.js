import { nextTestSetup } from 'e2e-utils'
import { gate, retry } from 'next-test-utils'
import { registerNavigationHistory } from '../navigation-history-utils'

describe('app dir - navigation', () => {
  const fixture = nextTestSetup({
    files: __dirname,
  })
  const { next, isNextDev, isNextStart, isNextDeploy } = fixture

  describe('hash', () => {
    it('should scroll to the specified hash', async () => {
      // Requests made to navigate, excluding prefetches: a hash-only
      // navigation is same-document and must not fetch data, while
      // prefetch heuristics are free to fire at any time.
      const navigationRscRequestUrls = new Set<string>()
      const browser = await next.browser('/hash', {
        beforePageLoad(page) {
          page.on('request', (req) => {
            const headers = req.headers()
            if (
              headers['rsc'] &&
              !headers['next-router-prefetch'] &&
              !headers['next-router-segment-prefetch']
            ) {
              navigationRscRequestUrls.add(req.url())
            }
          })
        },
      })

      const checkLink = async (
        val: number | string,
        expectedScroll: number
      ) => {
        const link = await browser.elementByCss(`#link-to-${val.toString()}`)
        const target = new URL(await link.getAttribute('href'), next.url)
        await link.click()

        // Both #top and #non-existent expect zero scroll. Don't start the
        // next navigation until the current hash has actually committed.
        await retry(async () => {
          expect(new URL(await browser.url()).hash).toBe(target.hash)
          expect(await browser.eval('window.pageYOffset')).toBe(expectedScroll)
        }, 10_000)
      }

      if (isNextStart || isNextDeploy) {
        await browser.waitForIdleNetwork()
      }

      // Wait for all network requests to finish, and then initialize the flag
      // used to determine if any navigation RSC requests are made.
      navigationRscRequestUrls.clear()

      await checkLink(6, 128)
      await checkLink(50, 744)
      await checkLink(160, 2284)
      await checkLink(300, 4244)
      await checkLink(500, 7044) // this one is hash only (`href="#hash-500"`)
      await checkLink('top', 0)
      await checkLink('non-existent', 0)

      if (!isNextDev) {
        // Hash-only navigations must not fetch any data.
        expect(Array.from(navigationRscRequestUrls)).toEqual([])
      }

      await checkLink('query-param', 2284)
      await browser.waitForIdleNetwork()

      const hasQueryParamRscRequest = Array.from(navigationRscRequestUrls).some(
        (url) => url.includes('with-query-param')
      )
      if (await gate('cacheComponents && prefetching')) {
        // The page doesn't read search params, and the layout's params didn't
        // change, so the navigation is served from the client cache.
        expect(hasQueryParamRscRequest).toBe(false)
      } else {
        // There should be an RSC request if the query param is changed
        expect(hasQueryParamRscRequest).toBe(true)
      }
    })

    it('should not scroll to hash when scroll={false} is set', async () => {
      const browser = await next.browser('/hash-changes')
      const curScroll = await browser.eval('document.documentElement.scrollTop')
      await browser.elementByCss('#scroll-to-name-item-400-no-scroll').click()
      expect(curScroll).toBe(
        await browser.eval('document.documentElement.scrollTop')
      )
    })
  })

  describe('hash-with-scroll-offset', () => {
    it('should scroll to the specified hash', async () => {
      const browser = await next.browser('/hash-with-scroll-offset')

      const checkLink = async (
        val: number | string,
        expectedScroll: number
      ) => {
        await browser.elementByCss(`#link-to-${val.toString()}`).click()
        await retry(
          () =>
            expect(browser.eval('window.pageYOffset')).resolves.toEqual(
              expectedScroll
            ),
          10_000
        )
      }

      await checkLink(6, 108)
      await checkLink(50, 724)
      await checkLink(160, 2264)
      await checkLink(300, 4224)
      await checkLink(500, 7024) // this one is hash only (`href="#hash-500"`)
      await checkLink('top', 0)
      await checkLink('non-existent', 0)
    })
  })

  describe('hash-link-back-to-same-page', () => {
    it('should scroll to the specified hash', async () => {
      const browser = await next.browser('/hash-link-back-to-same-page')

      const checkLink = async (
        val: number | string,
        expectedScroll: number
      ) => {
        await browser.elementByCss(`#link-to-${val.toString()}`).click()
        await retry(
          () =>
            expect(browser.eval('window.pageYOffset')).resolves.toEqual(
              expectedScroll
            ),
          10_000
        )
      }

      await checkLink(6, 114)
      await checkLink(50, 730)
      await checkLink(160, 2270)

      await browser
        .elementByCss('#to-other-page')
        // Navigate to other
        .click()
        // Wait for other ot load
        .waitForElementByCss('#link-to-home')
        // Navigate back to hash-link-back-to-same-page
        .click()
        // Wait for hash-link-back-to-same-page to load
        .waitForElementByCss('#to-other-page')

      await retry(() =>
        expect(browser.eval('window.pageYOffset')).resolves.toEqual(0)
      )
    })
  })

  describe('relative hashes and queries', () => {
    const pathname = '/nested-relative-query-and-hash'

    it('should preserve the fragment and scroll to the target after a relative redirect', async () => {
      const browser = await next.browser(pathname)
      await browser.elementByCss('#static-redirect').click()

      await retry(async () => {
        expect(await browser.url()).toBe(next.url + '/hash#hash-6')
        expect(
          await browser.eval(
            () => document.getElementById('hash-6')?.getBoundingClientRect().top
          )
        ).toBe(0)
      })
    })

    it('should preserve the fragment on a full page load after a build ID mismatch', async () => {
      const target = '/nested-navigation/books'
      let documentRequested = false
      const browser = await next.browser(pathname, {
        async beforePageLoad(page) {
          await page.route(
            (url) => url.pathname === target,
            async (route) => {
              const request = route.request()
              if (request.isNavigationRequest()) {
                documentRequested = true
                return route.continue()
              }
              if (!request.headers().rsc) return route.continue()

              const response = await route.fetch()
              await route.fulfill({
                response,
                headers: {
                  ...response.headers(),
                  'x-nextjs-deployment-id': 'different-build',
                },
              })
            }
          )
        },
      })

      await browser.elementByCss('#dynamic-direct').click()
      await retry(async () => {
        expect(documentRequested).toBe(true)
        expect(await browser.url()).toBe(next.url + target + '#all-books')
      })
    })

    it.each([
      ['dynamic-redirect', '/nested-navigation/books#all-books'],
      ['dynamic-direct', '/nested-navigation/books#all-books'],
    ])(
      'should preserve the fragment of a relative link (%s)',
      async (id, target) => {
        const browser = await next.browser(pathname)
        await browser.elementByCss('#' + id).click()

        await retry(() =>
          expect(browser.url()).resolves.toEqual(next.url + target)
        )
      }
    )

    it('should work with a hash-only href', async () => {
      const browser = await next.browser(pathname)
      await browser.elementByCss('#link-to-h1-hash-only').click()

      await retry(() =>
        expect(browser.url()).resolves.toEqual(next.url + pathname + '#h1')
      )
    })

    it('should work with a hash-only `router.push(...)`', async () => {
      const browser = await next.browser(pathname)
      await browser.elementByCss('#button-to-h3-hash-only').click()

      await retry(() =>
        expect(browser.url()).resolves.toEqual(next.url + pathname + '#h3')
      )
    })

    it('should work with a query-only href', async () => {
      const browser = await next.browser(pathname)
      await browser.elementByCss('#link-to-dummy-query').click()

      await retry(() =>
        expect(browser.url()).resolves.toEqual(
          next.url + pathname + '?foo=1&bar=2'
        )
      )
    })

    it('should work with both relative hashes and queries', async () => {
      const browser = await next.browser(pathname)
      await browser.elementByCss('#link-to-h2-with-hash-and-query').click()

      await retry(() =>
        expect(browser.url()).resolves.toEqual(
          next.url + pathname + '?here=ok#h2'
        )
      )

      // Only update hash
      await browser.elementByCss('#link-to-h1-hash-only').click()
      await retry(() =>
        expect(browser.url()).resolves.toEqual(
          next.url + pathname + '?here=ok#h1'
        )
      )

      // Replace all with new query
      await browser.elementByCss('#link-to-dummy-query').click()
      await retry(() =>
        expect(browser.url()).resolves.toEqual(
          next.url + pathname + '?foo=1&bar=2'
        )
      )

      // Add hash to existing query
      await browser.elementByCss('#link-to-h1-hash-only').click()
      await retry(() =>
        expect(browser.url()).resolves.toEqual(
          next.url + pathname + '?foo=1&bar=2#h1'
        )
      )

      // Update hash again via `router.push(...)`
      await browser.elementByCss('#button-to-h3-hash-only').click()
      await retry(() =>
        expect(browser.url()).resolves.toEqual(
          next.url + pathname + '?foo=1&bar=2#h3'
        )
      )
    })
  })

  describe('cross-pathname Link then same-pathname hash change', () => {
    const startPath = '/hash-cross-path-push'
    const destinationPath = '/hash-cross-path-push/destination'

    it('should replace (not concatenate) the hash when <Link> triggers the same-pathname hash change', async () => {
      const browser = await next.browser(startPath)

      await browser.elementByCss('#link-to-target-foo').click()
      await retry(() =>
        expect(browser.url()).resolves.toEqual(
          next.url + destinationPath + '#foo'
        )
      )

      await browser.elementByCss('#link-to-target-baz').click()
      await retry(() =>
        expect(browser.url()).resolves.toEqual(
          next.url + destinationPath + '#baz'
        )
      )
    })
  })

  // Dev runs these separately; start and deploy reuse the existing build.
  if (!isNextDev) registerNavigationHistory(fixture)
})
