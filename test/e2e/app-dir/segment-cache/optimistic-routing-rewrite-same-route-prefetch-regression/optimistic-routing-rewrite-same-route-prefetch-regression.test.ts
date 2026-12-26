import { nextTestSetup } from 'e2e-utils'
import { createRouterAct } from 'router-act'
import type { Page, Request } from 'playwright'

// Prefetching is disabled in dev, and route prediction only happens in a
// production build.
// @force-gate prefetching
describe('optimistic routing - rewrite onto the same route prefetch regression', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('learns the route of a rewritten URL from the prefetch response', async () => {
    let act: ReturnType<typeof createRouterAct>

    // Pre-fix, revealing a link to /warenkorb made the router request it again
    // and again, indefinitely. The route was predicted from the [[...path]]
    // pattern as path = ['warenkorb'], but the proxy rewrites the URL to
    // /cart, so every response was written under path = ['cart'] and the
    // predicted entries were never fulfilled. Under that loop `act` never
    // settles, so it's raced against a promise that rejects once the URL has
    // been requested more times than any correct sequence needs.
    const REWRITTEN_URL = '/warenkorb'
    const MAX_REQUESTS_TO_REWRITTEN_URL = 5
    let requestsToRewrittenUrl = 0
    let rejectOnLoop!: (error: Error) => void
    const loopDetected = new Promise<never>((_, reject) => {
      rejectOnLoop = reject
    })
    // Mark the rejection as handled in case it fires while no race is
    // pending; the assertions below still catch it.
    loopDetected.catch(() => {})

    async function actExpectingNoLoop<T>(
      scope: () => Promise<T> | T,
      config?: Parameters<typeof act>[1]
    ): Promise<unknown> {
      const actPromise = act(scope, config)
      // If the race rejects first, `act` keeps running until the page is torn
      // down; swallow its eventual rejection so it doesn't surface as an
      // unhandled promise rejection.
      actPromise.catch(() => {})
      return Promise.race([actPromise, loopDetected])
    }

    const browser = await next.browser('/', {
      beforePageLoad(page: Page) {
        act = createRouterAct(page)
        page.on('request', (request: Request) => {
          if (new URL(request.url()).pathname !== REWRITTEN_URL) {
            return
          }
          requestsToRewrittenUrl++
          if (requestsToRewrittenUrl > MAX_REQUESTS_TO_REWRITTEN_URL) {
            rejectOnLoop(
              new Error(
                `${REWRITTEN_URL} was requested more than ` +
                  `${MAX_REQUESTS_TO_REWRITTEN_URL} times after its link ` +
                  'was revealed. A client that keeps asking is looping.'
              )
            )
          }
        })
      },
    })

    // The initial page load renders / via [[...path]], which is when the
    // client learns the pattern for that URL shape.
    expect(await browser.elementById('path').text()).toBe('/')

    // Reveal the link. Its route is predicted from the pattern, and the
    // server's response contradicts the prediction. That response describes
    // the route the server rendered for the URL, so the client learns it from
    // there: one request, with no separate route tree request (/_tree)
    // afterwards.
    await actExpectingNoLoop(async () => {
      const toggle = await browser.elementByCss(
        `input[data-link-accordion="${REWRITTEN_URL}"]`
      )
      await toggle.click()
    })
    expect(requestsToRewrittenUrl).toBe(1)

    // Navigating to the rewritten URL renders the rewrite's destination.
    await actExpectingNoLoop(async () => {
      await browser.elementByCss(`a[href="${REWRITTEN_URL}"]`).click()
    })
    expect(await browser.elementById('path').text()).toBe('/cart')
    expect(await browser.url()).toBe(`${next.url}${REWRITTEN_URL}`)
  })

  it('navigates to a rewritten URL that was not prefetched', async () => {
    let act: ReturnType<typeof createRouterAct>
    const browser = await next.browser('/', {
      beforePageLoad(page: Page) {
        act = createRouterAct(page)
      },
    })
    expect(await browser.elementById('path').text()).toBe('/')

    // prefetch={false}, so revealing the link makes no requests.
    await act(async () => {
      const toggle = await browser.elementByCss(
        'input[data-link-accordion="/hilfe"]'
      )
      await toggle.click()
    }, 'no-requests')

    await act(async () => {
      await browser.elementByCss('a[href="/hilfe"]').click()
    })
    expect(await browser.elementById('path').text()).toBe('/help')
    expect(await browser.url()).toBe(`${next.url}/hilfe`)
  })
})
