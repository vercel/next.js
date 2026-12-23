import { nextTestSetup } from 'e2e-utils'
import { gate } from 'next-test-utils'
import { createRouterAct } from 'router-act'
import type { Page, Request } from 'playwright'

// Links aren't prefetched in dev.
// @force-gate prefetching
describe('optimistic routing - rewrite metadata prefetch loop', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('does not loop when a rewrite changes a param of a predicted route', async () => {
    let act: ReturnType<typeof createRouterAct>

    // `act` never settles while the router keeps sending requests. Instead of
    // waiting for the test to time out, fail as soon as the rewritten URL has
    // been requested more often than any correct sequence needs.
    const REWRITTEN_URL = '/de/warenkorb'
    const MAX_REQUESTS = 5
    let requestCount = 0
    let rejectOnLoop!: (error: Error) => void
    const loopDetected = new Promise<never>((_, reject) => {
      rejectOnLoop = reject
    })
    // The rejection may fire while nothing is racing against it.
    loopDetected.catch(() => {})

    async function actExpectingNoLoop(
      scope: () => Promise<void>,
      config?: Parameters<typeof act>[1]
    ): Promise<void> {
      const actPromise = act(scope, config)
      // If the loop is detected first, `act` rejects later, during teardown.
      actPromise.catch(() => {})
      await Promise.race([actPromise, loopDetected])
    }

    const browser = await next.browser('/', {
      beforePageLoad(page: Page) {
        act = createRouterAct(page)
        page.on('request', (request: Request) => {
          if (new URL(request.url()).pathname !== REWRITTEN_URL) {
            return
          }
          requestCount++
          if (requestCount > MAX_REQUESTS) {
            rejectOnLoop(
              new Error(
                `${REWRITTEN_URL} was requested more than ${MAX_REQUESTS} times`
              )
            )
          }
        })
      },
    })

    // Teach the router the /[locale]/[[...path]] pattern.
    await actExpectingNoLoop(async () => {
      await browser
        .elementByCss('input[data-link-accordion="/de/sauger"]')
        .click()
    })

    // The router predicts `path: warenkorb`, but the server rewrites the URL
    // and responds with the metadata for `path: cart`. The router must stop
    // predicting this route instead of asking for the same metadata again.
    await actExpectingNoLoop(
      async () => {
        await browser
          .elementByCss(`input[data-link-accordion="${REWRITTEN_URL}"]`)
          .click()
      },
      // With Cache Components, the prefetched shell is reused for every param
      // value, so there's nothing left to request.
      (await gate((c) => c.cacheComponents)) ? 'no-requests' : undefined
    )

    await actExpectingNoLoop(
      async () => {
        await browser.elementByCss(`a[href="${REWRITTEN_URL}"]`).click()
      },
      { includes: 'Page: cart' }
    )
    expect(await browser.elementById('page').text()).toBe('Page: cart')
    expect(await browser.eval('document.title')).toBe('Title of cart')
  })
})
