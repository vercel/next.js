import { nextTestSetup } from 'e2e-utils'
import { getTitle, retry } from 'next-test-utils'
import { registerNavigationRedirects } from '../navigation-redirects-utils'

describe('app dir - navigation', () => {
  const fixture = nextTestSetup({
    files: __dirname,
  })
  const { next, isNextDev } = fixture

  describe('not-found', () => {
    it('should trigger not-found in a server component', async () => {
      const browser = await next.browser('/not-found/servercomponent')

      expect(
        await browser.waitForElementByCss('#not-found-component').text()
      ).toBe('Not Found!')
      expect(
        await browser
          .waitForElementByCss('meta[name="robots"]')
          .getAttribute('content')
      ).toBe('noindex')
    })

    it('should trigger not-found in a client component', async () => {
      const browser = await next.browser('/not-found/clientcomponent')
      expect(
        await browser.waitForElementByCss('#not-found-component').text()
      ).toBe('Not Found!')
      expect(
        await browser
          .waitForElementByCss('meta[name="robots"]')
          .getAttribute('content')
      ).toBe('noindex')
    })
    it('should trigger not-found client-side', async () => {
      const browser = await next.browser('/not-found/client-side')
      await browser
        .elementByCss('button')
        .click()
        .waitForElementByCss('#not-found-component')
      expect(await browser.elementByCss('#not-found-component').text()).toBe(
        'Not Found!'
      )
      expect(
        await browser
          .waitForElementByCss('meta[name="robots"]')
          .getAttribute('content')
      ).toBe('noindex')
    })
    it('should trigger not-found while streaming', async () => {
      const browser = await next.browser('/not-found/suspense')
      expect(
        await browser.waitForElementByCss('#not-found-component').text()
      ).toBe('Not Found!')
      expect(
        await browser
          .waitForElementByCss('meta[name="robots"]')
          .getAttribute('content')
      ).toBe('noindex')
    })
  })

  // Dev runs these separately; start and deploy reuse the existing build.
  if (!isNextDev) registerNavigationRedirects(fixture)

  describe('external push', () => {
    it('should push external url without affecting hooks', async () => {
      // Log with sessionStorage to persist across navigations
      const storageKey = Math.random()
      const browser = await next.browser(`/external-push/${storageKey}`)
      await browser.elementByCss('#go').click()
      await browser.waitForCondition(
        'window.location.origin === "https://example.vercel.sh"'
      )

      // Now check the logs...
      await browser.get(`${next.url}/external-push/${storageKey}`)
      const stored = JSON.parse(await browser.elementByCss('pre').text())
      let expected = {
        // Only one navigation
        'navigate-https://example.vercel.sh/stuff?abc=123': '1',
        'navigation-supported': 'true',
        // Make sure /stuff?abc=123 is not logged here
        [`path-/external-push/${storageKey}`]: 'true',
        // isPending should have been true until the page unloads
        lastIsPending: 'true',
      }

      if (stored['navigation-supported'] !== 'true') {
        // Old browser. Can't know how many times we navigated. Oh well.
        expected['navigation-supported'] = 'false'
        for (const key in expected) {
          if (key.startsWith('navigate-')) {
            delete expected[key]
          }
        }
      }

      expect(stored).toEqual(expected)
    })
  })

  describe('SEO', () => {
    it('should emit noindex meta tag for not found page when streaming', async () => {
      const noIndexTag = '<meta name="robots" content="noindex"/>'
      const defaultViewportTag =
        '<meta name="viewport" content="width=device-width, initial-scale=1"/>'
      const devErrorMetadataTag =
        '<meta name="next-error" content="not-found"/>'
      const html = await next.render('/not-found/suspense')

      expect(html).toContain(noIndexTag)
      // only contain once
      expect(html.split(noIndexTag).length).toBe(2)
      expect(html.split(defaultViewportTag).length).toBe(2)
      if (isNextDev) {
        // only contain dev error tag once
        expect(html.split(devErrorMetadataTag).length).toBe(2)
      }
    })

    it('should emit refresh meta tag for redirect page when streaming', async () => {
      const html = await next.render('/redirect/suspense')
      expect(html).toContain(
        '<meta id="__next-page-redirect" http-equiv="refresh" content="1;url=/redirect/result"/>'
      )
    })

    it('should emit refresh meta tag (permanent) for redirect page when streaming', async () => {
      const html = await next.render('/redirect/suspense-2')
      expect(html).toContain(
        '<meta id="__next-page-redirect" http-equiv="refresh" content="0;url=/redirect/result"/>'
      )
    })

    it('should contain default meta tags in error page', async () => {
      const html = await next.render('/not-found/servercomponent')
      expect(html).toContain('<meta name="robots" content="noindex"/>')
      expect(html).toContain(
        '<meta name="viewport" content="width=device-width, initial-scale=1"/>'
      )
    })

    it('should not log 404 errors in ipc server', async () => {
      await next.fetch('/this-path-does-not-exist')
      expect(next.cliOutput).not.toInclude(
        'PageNotFoundError: Cannot find module for page'
      )
    })
  })

  describe('navigating to a page with async metadata', () => {
    it('shows a fallback when prefetch was pending', async () => {
      const resolveMetadataDuration = 5000
      const browser = await next.browser('/metadata-await-promise')

      // Hopefully this click happened before the prefetch was completed.
      // TODO: Programmatically trigger prefetch e.g. by mounting the link later.
      await browser
        .elementByCss("[href='/metadata-await-promise/nested']")
        .click()

      await retry(async () => {
        expect(await browser.elementById('page-content').text()).toBe('Content')
        expect(await getTitle(browser)).toBe('Async Title')
      }, resolveMetadataDuration + 5000)
    })

    it('shows a fallback when prefetch completed', async () => {
      const resolveMetadataDuration = 5000
      let prefetchCompletedPromise: Promise<unknown> | undefined
      const browser = await next.browser('/metadata-await-promise', {
        beforePageLoad(page) {
          if (!isNextDev) {
            prefetchCompletedPromise = page.waitForResponse(
              (res) =>
                new URL(res.url()).pathname ===
                  '/metadata-await-promise/nested' &&
                res.request().headers()['rsc'] === '1',
              { timeout: resolveMetadataDuration + 10_000 }
            )
          }
        },
      })

      if (!isNextDev) {
        await prefetchCompletedPromise
        await browser.waitForIdleNetwork()
      }

      await browser
        .elementByCss("[href='/metadata-await-promise/nested']")
        .click()

      if (!isNextDev) {
        expect(
          await browser
            .waitForElementByCss('title', resolveMetadataDuration + 500)
            .text()
        ).toBe('Async Title')
      }

      expect(await browser.elementById('page-content').text()).toBe('Content')
    })
  })

  describe('middleware redirect', () => {
    it('should change browser location when router.refresh() gets a redirect response', async () => {
      if (isNextDev) {
        // The browser location only changes at the end of a chain of requests:
        // the page posts to `/api/set-token`, calls `router.refresh()`, and the
        // refresh gets a middleware redirect to the dashboard. In dev the first
        // request to each of those routes compiles it on demand, which costs
        // seconds on a CI runner. Hit them here so the chain below does not pay
        // for it.
        await next.fetch('/api/set-token', { method: 'POST' })
        await next.fetch('/redirect-on-refresh/dashboard')
      }

      const browser = await next.browser('/redirect-on-refresh/auth')
      await retry(async () =>
        expect(await browser.url()).toBe(
          next.url + '/redirect-on-refresh/dashboard'
        )
      )
    })
  })
})
