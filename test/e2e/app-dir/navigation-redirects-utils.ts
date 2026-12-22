import type { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

export function registerNavigationRedirects({
  next,
  isNextDev,
}: ReturnType<typeof nextTestSetup>) {
  describe('redirect', () => {
    describe('components', () => {
      it('should redirect in a server component', async () => {
        const browser = await next.browser('/redirect/servercomponent')
        await browser.waitForElementByCss('#result-page')
        expect(await browser.elementByCss('#result-page').text()).toBe(
          'Result Page'
        )
      })

      it('should redirect in a client component', async () => {
        const browser = await next.browser('/redirect/clientcomponent')
        await browser.waitForElementByCss('#result-page')
        expect(await browser.elementByCss('#result-page').text()).toBe(
          'Result Page'
        )
      })

      it('should redirect client-side', async () => {
        const browser = await next.browser('/redirect/client-side')
        await browser
          .elementByCss('button')
          .click()
          .waitForElementByCss('#result-page')
        expect(await browser.elementByCss('#result-page').text()).toBe(
          'Result Page'
        )
      })

      it('should redirect to external url', async () => {
        const browser = await next.browser('/redirect/external')
        expect(await browser.waitForElementByCss('h1').text()).toBe(
          'Example Domain'
        )
      })

      it('should redirect to external url, initiating only once', async () => {
        const storageKey = Math.random()
        const browser = await next.browser(
          `/redirect/external-log/${storageKey}`
        )
        expect(await browser.waitForElementByCss('h1').text()).toBe(
          'Example Domain'
        )

        // Now check the logs...
        await browser.get(
          `${next.url}/redirect/external-log/${storageKey}?read=1`
        )
        const stored = JSON.parse(await browser.elementByCss('pre').text())

        if (stored['navigation-supported'] === 'false') {
          // Old browser. Can't know how many times we navigated. Oh well.
          return
        }

        expect(stored['navigation-supported']).toEqual('true')

        // This one is a bit flaky during dev, original notes by @sophiebits:
        // > Not actually sure why this is '2' in dev. Possibly something
        // > related to an update triggered by <HotReload>?
        expect(stored['navigate-https://example.vercel.sh/']).toBeOneOf(
          isNextDev ? ['1', '2'] : ['1']
        )
      })

      it.each(['/redirect/servercomponent', 'redirect/redirect-with-loading'])(
        'should only trigger the redirect once (%s)',
        async (path) => {
          const requestedPathnames: string[] = []

          const browser = await next.browser(path, {
            beforePageLoad(page) {
              page.on('request', async (req) => {
                requestedPathnames.push(new URL(req.url()).pathname)
              })
            },
          })

          const initialTimestamp = await browser
            .waitForElementByCss('#timestamp')
            .text()

          let attempts = 0
          const maxAttempts = 5

          try {
            // this ensures the timestamp remains "stable" (ie, we didn't trigger another redirect)
            await retry(async () => {
              const currentTimestamp = await browser
                .elementByCss('#timestamp')
                .text()

              attempts++

              // If the timestamp has changed, throw immediately.
              if (currentTimestamp !== initialTimestamp) {
                throw new Error(
                  `Timestamp has changed from the initial '${initialTimestamp}' to '${currentTimestamp}'`
                )
              }

              // If we've reached the last attempt without the timestamp changing, force a retry failure to keep going.
              if (attempts < maxAttempts) {
                throw new Error('Forcing continue')
              }
            })
          } catch (err) {
            // If we catch the "Forcing continue" error, it means our condition held until the end.
            // If it's a different error (i.e., the timestamp changed), we rethrow it.
            if (err.message !== 'Forcing continue') {
              throw err // Rethrow if the error is not our "force continue" error.
            }
            // If it's our "forcing continue" error, do nothing. This means we succeeded.
          }

          // Ensure the redirect target page was only requested once.
          expect(
            requestedPathnames.filter(
              (pathname) => pathname === '/redirect/result'
            )
          ).toHaveLength(1)
        }
      )
    })

    describe('next.config.js redirects', () => {
      it('should redirect from next.config.js', async () => {
        const browser = await next.browser('/redirect/a')
        expect(await browser.elementByCss('h1').text()).toBe('redirect-dest')
        expect(await browser.url()).toBe(next.url + '/redirect-dest')
      })

      it('should redirect from next.config.js with link navigation', async () => {
        const browser = await next.browser('/redirect/next-config-redirect')
        await browser
          .elementByCss('#redirect-a')
          .click()
          .waitForElementByCss('h1')
        expect(await browser.elementByCss('h1').text()).toBe('redirect-dest')
        expect(await browser.url()).toBe(next.url + '/redirect-dest')
      })
    })

    describe('middleware redirects', () => {
      it('should redirect from middleware', async () => {
        const browser = await next.browser('/redirect-middleware-to-dashboard')
        expect(await browser.elementByCss('h1').text()).toBe('redirect-dest')
        expect(await browser.url()).toBe(next.url + '/redirect-dest')
      })

      it('should redirect from middleware with link navigation', async () => {
        const browser = await next.browser('/redirect/next-middleware-redirect')
        await browser
          .elementByCss('#redirect-middleware')
          .click()
          .waitForElementByCss('h1')
        expect(await browser.elementByCss('h1').text()).toBe('redirect-dest')
        expect(await browser.url()).toBe(next.url + '/redirect-dest')
      })
    })
  })
}
