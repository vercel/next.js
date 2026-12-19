import { nextTestSetup } from 'e2e-utils'
import { retry, waitFor } from 'next-test-utils'

// bump this every time you want to validate flakiness: 1

describe('app dir - navigation', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname,
  })

  describe('query string', () => {
    it('should set query correctly', async () => {
      const browser = await next.browser('/')
      expect(await browser.elementById('query').text()).toMatchInlineSnapshot(
        `"<empty-query>"`
      )

      await browser.elementById('set-query').click()

      await retry(() =>
        expect(browser.elementById('query').text()).resolves.toEqual('a=b&c=d')
      )

      const url = new URL(await browser.url())
      expect(url.searchParams.toString()).toMatchInlineSnapshot(`"a=b&c=d"`)
    })

    it('should set query with semicolon correctly', async () => {
      const browser = await next.browser('/redirect/semicolon')

      await retry(() =>
        expect(browser.elementById('query').text()).resolves.toEqual('a=b%3Bc')
      )

      const url = new URL(await browser.url())
      expect(url.searchParams.toString()).toBe('a=b%3Bc')
    })

    it('should handle unicode search params', async () => {
      const requests: Array<{
        pathname: string
        ok: boolean
        headers: Record<string, string>
      }> = []

      const browser = await next.browser('/search-params?name=名', {
        beforePageLoad(page) {
          page.on('response', async (res) => {
            requests.push({
              pathname: new URL(res.url()).pathname,
              ok: res.ok(),
              headers: res.headers(),
            })
          })
        },
      })

      expect(await browser.elementById('name').text()).toBe('名')
      await browser.elementById('link').click()
      await browser.waitForElementByCss('#set-query')

      await retry(() =>
        expect(requests).toContainEqual({
          pathname: '/',
          ok: true,
          headers: expect.objectContaining({
            'content-type': 'text/x-component',
          }),
        })
      )
    })

    it('should not reset shallow url updates on prefetch', async () => {
      const browser = await next.browser('/search-params/shallow')
      const button = await browser.elementByCss('button')
      await button.click()
      expect(await browser.url()).toMatch(/\?foo=bar$/)
      const link = await browser.elementByCss('a')
      await link.hover()
      // Hovering a prefetch link should keep the URL intact
      expect(await browser.url()).toMatch(/\?foo=bar$/)
    })

    describe('useParams identity between renders', () => {
      it.each([
        {
          router: 'app',
          pathname: '/search-params/foo',
          // App Router doesn't re-render on initial load (the params are baked
          // server side).
          waitForNEffects: 1,
        },
        {
          router: 'pages',
          pathname: '/search-params-pages/foo',
          // Pages Router re-renders on initial load and after hydration, the
          // params when initially loaded are null.
          waitForNEffects: 2,
        },
      ])(
        'should be stable in $router',
        async ({ pathname, waitForNEffects }) => {
          const browser = await next.browser(pathname)

          // Expect to see the params changed message at least twice.
          let lastLogIndex = await retry(async () => {
            const logs: Array<{ message: string }> = await browser.log()

            expect(
              logs.filter(({ message }) => message === 'params changed')
            ).toHaveLength(waitForNEffects)

            return logs.length
          })

          await browser.elementById('rerender-button').click()
          await browser.elementById('rerender-button').click()
          await browser.elementById('rerender-button').click()

          await retry(async () => {
            const rerender = await browser.elementById('rerender-button').text()

            expect(rerender).toBe('Re-Render 3')
          })

          let logs: Array<{ message: string }> = await browser.log()
          expect(logs.slice(lastLogIndex)).not.toContainEqual(
            expect.objectContaining({
              message: 'params changed',
            })
          )

          lastLogIndex = logs.length

          await browser.elementById('change-params-button').click()

          await retry(async () => {
            logs = await browser.log()

            expect(logs.slice(lastLogIndex)).toContainEqual(
              expect.objectContaining({
                message: 'params changed',
              })
            )
          })
        }
      )
    })
  })

  describe('navigation between pages and app', () => {
    it('should not contain _rsc query while navigating from app to pages', async () => {
      // Initiate with app
      const browser = await next.browser('/assertion/page')
      await browser
        .elementByCss('#link-to-pages')
        .click()
        .waitForElementByCss('#link-to-app')
      expect(await browser.url()).toBe(next.url + '/some')
      await browser
        .elementByCss('#link-to-app')
        .click()
        .waitForElementByCss('#link-to-pages')
      expect(await browser.url()).toBe(next.url + '/assertion/page')
    })

    it('should not contain _rsc query while navigating from pages to app', async () => {
      // Initiate with pages
      const browser = await next.browser('/some')
      await browser
        .elementByCss('#link-to-app')
        .click()
        .waitForElementByCss('#link-to-pages')
      expect(await browser.url()).toBe(next.url + '/assertion/page')
      await browser
        .elementByCss('#link-to-pages')
        .click()
        .waitForElementByCss('#link-to-app')
      expect(await browser.url()).toBe(next.url + '/some')
    })

    it('should not omit the hash while navigating from app to pages', async () => {
      const browser = await next.browser('/hash-link-to-pages-router')
      await browser
        .elementByCss('#link-to-pages-router')
        .click()
        .waitForElementByCss('#link-to-app')
      await retry(() =>
        expect(browser.url()).resolves.toEqual(next.url + '/some#non-existent')
      )
    })

    if (!isNextDev) {
      // this test is pretty hard to test in playwright, so most of the heavy lifting is in the page component itself
      // it triggers a hover on a link to initiate a prefetch request every second, and so we check that
      // it doesn't repeatedly initiate the mpa navigation request
      it('should not continously initiate a mpa navigation to the same URL when router state changes', async () => {
        let requestCount = 0
        await next.browser('/mpa-nav-test', {
          // The page immediately clicks a link to `/slow-page` (which stalls for
          // 100s) inside useEffect, which can block Playwright's hydration eval.
          waitHydration: false,
          beforePageLoad(page) {
            page.on('request', (request) => {
              const url = new URL(request.url())
              // skip rsc prefetches
              if (url.pathname === '/slow-page' && !url.search) {
                requestCount++
              }
            })
          },
        })

        await retry(async () => {
          expect(requestCount).toBeGreaterThanOrEqual(1)
        })

        // wait a few seconds since prefetches are triggered in 1s intervals in the page component
        await waitFor(5000)

        expect(requestCount).toBe(1)
      })
    }
  })

  describe('nested navigation', () => {
    it('should navigate to nested pages', async () => {
      const browser = await next.browser('/nested-navigation')
      expect(await browser.elementByCss('h1').text()).toBe('Home')

      const pages = [
        ['Electronics', ['Phones', 'Tablets', 'Laptops']],
        ['Clothing', ['Tops', 'Shorts', 'Shoes']],
        ['Books', ['Fiction', 'Biography', 'Education']],
      ] as const

      for (const [category, subCategories] of pages) {
        expect(
          await browser
            .elementByCss(
              `a[href="/nested-navigation/${category.toLowerCase()}"]`
            )
            .click()
            .waitForElementByCss(`#all-${category.toLowerCase()}`)
            .text()
        ).toBe(`All ${category}`)

        for (const subcategory of subCategories) {
          expect(
            await browser
              .elementByCss(
                `a[href="/nested-navigation/${category.toLowerCase()}/${subcategory.toLowerCase()}"]`
              )
              .click()
              .waitForElementByCss(`#${subcategory.toLowerCase()}`)
              .text()
          ).toBe(`${subcategory}`)
        }
      }
    })

    it('should load chunks correctly without double encoding of url', async () => {
      const browser = await next.browser('/router')

      await browser
        .elementByCss('#dynamic-link')
        .click()
        .waitForElementByCss('#dynamic-gsp-content')

      expect(await browser.elementByCss('#dynamic-gsp-content').text()).toBe(
        'slug:1'
      )
    })
  })

  describe('navigations when attaching a Proxy to `window.Promise`', () => {
    it('should navigate without issue', async () => {
      const browser = await next.browser('/nested-navigation')
      await browser.eval(`window.Promise = new Proxy(window.Promise, {})`)

      expect(await browser.elementByCss('h1').text()).toBe('Home')

      const pages = [
        ['Electronics', ['Phones', 'Tablets', 'Laptops']],
        ['Clothing', ['Tops', 'Shorts', 'Shoes']],
        ['Books', ['Fiction', 'Biography', 'Education']],
        ['Shoes', []],
      ] as const

      for (const [category, subCategories] of pages) {
        expect(
          await browser
            .elementByCss(
              `a[href="/nested-navigation/${category.toLowerCase()}"]`
            )
            .click()
            .waitForElementByCss(`#all-${category.toLowerCase()}`)
            .text()
        ).toBe(`All ${category}`)

        for (const subcategory of subCategories) {
          expect(
            await browser
              .elementByCss(
                `a[href="/nested-navigation/${category.toLowerCase()}/${subcategory.toLowerCase()}"]`
              )
              .click()
              .waitForElementByCss(`#${subcategory.toLowerCase()}`)
              .text()
          ).toBe(`${subcategory}`)
        }
      }
    })
  })

  describe('navigating to dynamic params & changing the casing', () => {
    it('should load the page correctly', async () => {
      const browser = await next.browser('/dynamic-param-casing-change')

      // note the casing here capitalizes `ParamA`
      await browser
        .elementByCss("[href='/dynamic-param-casing-change/ParamA']")
        .click()

      // Dev compiles each target route on demand. Wait for the destination to
      // render, because a slow compile can exceed retry()'s 3s default.

      // note the `paramA` casing has now changed
      await browser
        .waitForElementByCss(
          "[href='/dynamic-param-casing-change/paramA/noParam']"
        )
        .click()

      await browser.waitForElementByCss('#no-param-page')
      expect(await browser.elementByCss('body').text()).toContain(
        'noParam page'
      )

      await browser.back()

      await browser
        .elementByCss("[href='/dynamic-param-casing-change/paramA/paramB']")
        .click()

      await browser.waitForElementByCss('#param-b-page')
      expect(await browser.elementByCss('body').text()).toContain(
        '[paramB] page'
      )
    })
  })

  if (isNextDev) {
    describe('locale warnings', () => {
      it('should warn about using the `locale` prop with `next/link` in app router', async () => {
        const browser = await next.browser('/locale-app')

        await retry(async () => {
          const logs = await browser.log()
          expect(logs).toContainEqual(
            expect.objectContaining({
              message: expect.stringContaining(
                'The `locale` prop is not supported in `next/link` while using the `app` router.'
              ),
              source: 'warning',
            })
          )
        })
      })

      it('should have no warnings in pages router', async () => {
        const browser = await next.browser('/locale-pages')
        const logs = await browser.log()
        expect(logs.filter((log) => log.source === 'warning')).toHaveLength(0)
      })
    })
  }

  describe('useRouter identity between navigations', () => {
    it('should preserve identity when navigating to the same page', async () => {
      const browser = await next.browser('/use-router/same-page')

      expect(await browser.elementByCss('#count-from-server').text()).toBe('0')
      expect(
        await browser.elementByCss('#count-from-client-state').text()
      ).toBe('0')
      expect(await browser.elementByCss('#router-change-count').text()).toBe(
        '0'
      )

      for (let i = 1; i <= 3; i++) {
        await browser.elementByCss('#trigger-push').click()
        await retry(async () => {
          expect(await browser.elementByCss('#count-from-server').text()).toBe(
            `${i}`
          )
          // the client state is independent from the count we keep in the queryparam.
          // we expect it to stay mounted and thus keep its own count.
          // if it was getting unmounted, then its count of router changes would always stay at 0.
          expect(
            await browser.elementByCss('#count-from-client-state').text()
          ).toBe(`${i}`)
          expect(
            await browser.elementByCss('#router-change-count').text()
          ).toBe('0')
        })
      }
    })

    it('should preserve identity when navigating between different pages', async () => {
      const browser = await next.browser('/use-router/shared-layout/one')

      expect(await browser.elementByCss('h1').text()).toBe('One')
      expect(
        await browser.elementByCss('#count-from-client-state').text()
      ).toBe('0')
      expect(await browser.elementByCss('#router-change-count').text()).toBe(
        '0'
      )

      for (let i = 1; i <= 3; i++) {
        await browser.elementByCss('#trigger-push').click()
        await retry(async () => {
          expect(await browser.elementByCss('h1').text()).toBe(
            i % 2 === 0 ? 'One' : 'Two'
          )
          // we expect the client part to stay mounted and thus keep its own count.
          // if it was getting unmounted, then its count of router changes would always be 0.
          expect(
            await browser.elementByCss('#count-from-client-state').text()
          ).toBe(`${i}`)
          expect(
            await browser.elementByCss('#router-change-count').text()
          ).toBe('0')
        })
      }
    })
  })
})
