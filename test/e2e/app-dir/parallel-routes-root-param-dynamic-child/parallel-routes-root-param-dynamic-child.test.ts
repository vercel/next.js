import { retry } from 'next-test-utils'
import {
  registerWithGenerateStaticParams,
  registerWithoutGenerateStaticParams,
  setupDynamicChildTests,
} from './test-utils'

describe('parallel-routes-root-param-dynamic-child', () => {
  const context = setupDynamicChildTests()
  const { isNextDev, createBrowserActor } = context

  if (!isNextDev) {
    describe('Prefetching', () => {
      it('prefetches the 404 pages correctly', async () => {
        await createBrowserActor('/en', { waitForPrefetch: true })

        // If we got here without errors, the prefetch responses completed successfully
        // without problematic redirects (like 307). Those will throw because
        // it'll hit the net::ERR_TOO_MANY_REDIRECTS error.
      })
    })
  }

  describe('Base Routes', () => {
    it.each(['en', 'fr'])(
      'should render a 200 for /%s (in generateStaticParams)',
      async (locale) => {
        const { browser } = await createBrowserActor(`/${locale}`)

        await retry(async () => {
          expect(await browser.elementByCss('#locale-page').text()).toBe(
            `Locale: ${locale}`
          )
        })
      }
    )

    it('should render a 404 for /es (not in generateStaticParams)', async () => {
      const { browser } = await createBrowserActor('/es', { errorPage: true })

      expect(await browser.elementByCss('.next-error-h1').text()).toBe('404')
    })
  })

  if (!isNextDev) {
    registerWithoutGenerateStaticParams(context)
    registerWithGenerateStaticParams(context)
  }
})
