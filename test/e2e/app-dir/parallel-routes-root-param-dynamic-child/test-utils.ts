import { join } from 'node:path'
import { FileRef, nextTestSetup } from 'e2e-utils'
import { createRouterAct } from 'router-act'
import { setTimeout } from 'node:timers/promises'
import { retry } from 'next-test-utils'

export function setupDynamicChildTests() {
  const { next, isNextDev } = nextTestSetup({
    files: { app: new FileRef(join(__dirname, 'app')) },
  })

  async function createBrowserActor(
    url: string,
    {
      errorPage = false,
      waitForPrefetch = false,
    }: {
      errorPage?: boolean
      waitForPrefetch?: boolean
    } = {}
  ) {
    let act: ReturnType<typeof createRouterAct>
    const browser = await next.browser(url, {
      beforePageLoad(page) {
        act = createRouterAct(page, { allowErrorStatusCodes: [404] })
      },
      // throttling the CPU to rule out flakiness based on how quickly the page loads
      cpuThrottleRate: 6,
    })

    // If we're on the error page, we don't have a nav element to wait for.
    if (errorPage) {
      return { act, browser }
    }

    if (waitForPrefetch) {
      // The page has navigation links that will be automatically prefetched.
      // Some routes will 404 (like /es which isn't in generateStaticParams),
      // so we allow 404 status codes. Let's reveal the navigation links and let
      // the prefetching occur.
      await act(
        async () => {
          await browser.elementByCss('#reveal').click()

          // Ensure the navigation is visible
          await browser.elementByCss('#nav')

          // Wait for 500ms to ensure all links are visible
          await setTimeout(500)

          // Scroll to bottom to ensure all links enter viewport and trigger prefetches
          await browser.eval('window.scrollTo(0, document.body.scrollHeight)')

          // Wait for 500ms to ensure all links are visible
          await setTimeout(500)
        },
        // If we're in development, we don't have any prefetching to wait for.
        isNextDev ? 'no-requests' : undefined
      )
    } else {
      // Most assertions only need the nav revealed, and should not block on
      // background prefetch request completion.
      await browser.elementByCss('#reveal').click()
      await browser.elementByCss('#nav')
      await setTimeout(500)
      await browser.eval('window.scrollTo(0, document.body.scrollHeight)')
      await setTimeout(500)
    }

    return { act, browser }
  }

  return { next, isNextDev, createBrowserActor }
}

type DynamicChildTestContext = ReturnType<typeof setupDynamicChildTests>

export function registerWithoutGenerateStaticParams({
  createBrowserActor,
}: DynamicChildTestContext) {
  describe('Without generateStaticParams (no-gsp)', () => {
    it.each(['en', 'fr', 'es'])(
      'should render a 200 for /%s/no-gsp/stories/dynamic-123',
      async (locale) => {
        const { browser, act } = await createBrowserActor('/en')

        await act(async () => {
          await browser
            .elementByCss(`[href="/${locale}/no-gsp/stories/dynamic-123"]`)
            .click()
        })

        await retry(async () => {
          expect(await browser.elementByCss('#story-locale').text()).toBe(
            `Locale: ${locale}`
          )
          expect(await browser.elementByCss('#story-slug').text()).toBe(
            'Story: dynamic-123'
          )
        })
      }
    )

    it('should allow dynamic params even with /es locale', async () => {
      // Even though /es is not in the root generateStaticParams,
      // no-gsp routes should still work because they don't enforce static params
      const { browser } = await createBrowserActor(
        '/es/no-gsp/stories/dynamic-123'
      )

      expect(await browser.elementByCss('#story-locale').text()).toBe(
        'Locale: es'
      )
      expect(await browser.elementByCss('#story-slug').text()).toBe(
        'Story: dynamic-123'
      )
    })
  })
}

export function registerWithGenerateStaticParams({
  next,
  createBrowserActor,
}: DynamicChildTestContext) {
  describe('With generateStaticParams (gsp)', () => {
    describe('Static params (static-123)', () => {
      it.each(['en', 'fr'])(
        'should render a 200 for /%s/gsp/stories/static-123',
        async (locale) => {
          const { browser, act } = await createBrowserActor(`/${locale}`)

          await act(async () => {
            await browser
              .elementByCss(`[href="/${locale}/gsp/stories/static-123"]`)
              .click()
          })

          await retry(async () => {
            expect(await browser.elementByCss('#story-locale').text()).toBe(
              `Locale: ${locale}`
            )
            expect(await browser.elementByCss('#story-slug').text()).toBe(
              'Story: static-123'
            )
          })
        }
      )

      it('should render a 404 for /es/gsp/stories/static-123 (locale not in generateStaticParams)', async () => {
        const response = await next.fetch('/es/gsp/stories/static-123')
        expect(response.status).toBe(404)
      })
    })

    describe('Dynamic params (dynamic-123)', () => {
      it.each(['en', 'fr'])(
        'should render a 404 for /%s/gsp/stories/dynamic-123 (slug not in generateStaticParams)',
        async (locale) => {
          // Navigate from a valid locale page to a slug that isn't in
          // generateStaticParams and assert the client renders the 404.
          //
          // We deliberately don't use `createRouterAct` here. The page eagerly
          // prefetches its sibling nav links — several of which are themselves
          // 404 routes — so the prefetch network doesn't reliably go idle.
          // Wrapping the navigation in `act` (which waits for a quiet network)
          // would time out. This test only cares about the rendered result,
          // not the prefetch traffic.
          const browser = await next.browser(`/${locale}`, {
            cpuThrottleRate: 6,
          })
          await browser.elementByCss('#reveal').click()
          await browser.elementByCss('#nav')
          await browser
            .elementByCss(`[href="/${locale}/gsp/stories/dynamic-123"]`)
            .click()

          await retry(async () => {
            expect(await browser.elementByCss('.next-error-h1').text()).toBe(
              '404'
            )
          })
        }
      )

      it('should render a 404 for /es/gsp/stories/dynamic-123 (both locale and slug not allowed)', async () => {
        const response = await next.fetch('/es/gsp/stories/dynamic-123')
        expect(response.status).toBe(404)
      })
    })
  })
}
