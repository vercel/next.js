import { nextTestSetup } from 'e2e-utils'
import { createRouterAct } from 'router-act'
import type { Page, Request } from 'playwright'

// Prefetching is disabled in dev, and route prediction only happens in a
// production build.
// @force-gate prefetching
describe('optimistic routing - rewrite prefetch loop regression', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  async function setup() {
    let act!: ReturnType<typeof createRouterAct>
    const requests: Array<{ pathname: string; segment: string | undefined }> =
      []

    // `act` never settles while the router keeps sending requests. Instead of
    // waiting for the test to time out, fail as soon as a URL has been
    // requested more often than any correct sequence needs.
    const MAX_REQUESTS_PER_URL = 5
    let rejectOnLoop!: (error: Error) => void
    const loopDetected = new Promise<never>((_, reject) => {
      rejectOnLoop = reject
    })
    // The rejection may fire while nothing is racing against it.
    loopDetected.catch(() => {})

    const browser = await next.browser('/', {
      beforePageLoad(page: Page) {
        act = createRouterAct(page)
        page.on('request', (request: Request) => {
          const headers = request.headers()
          if (headers['rsc'] === undefined) {
            return
          }
          const { pathname } = new URL(request.url())
          requests.push({
            pathname,
            segment: headers['next-router-segment-prefetch'],
          })
          const count = requests.filter((r) => r.pathname === pathname).length
          if (count > MAX_REQUESTS_PER_URL) {
            rejectOnLoop(
              new Error(
                `${pathname} was requested more than ${MAX_REQUESTS_PER_URL} times`
              )
            )
          }
        })
      },
    })

    async function actExpectingNoLoop(
      scope: () => Promise<void>,
      config?: Parameters<typeof act>[1]
    ): Promise<void> {
      const actPromise = act(scope, config)
      // If the loop is detected first, `act` rejects later, during teardown.
      actPromise.catch(() => {})
      await Promise.race([actPromise, loopDetected])
    }

    async function reveal(href: string) {
      await actExpectingNoLoop(async () => {
        await browser
          .elementByCss(`input[data-link-accordion="${href}"]`)
          .click()
      })
    }

    return { browser, requests, reveal, actExpectingNoLoop }
  }

  it('does not loop when a predicted route is rewritten to a different param value', async () => {
    const { browser, reveal, actExpectingNoLoop } = await setup()

    // The client learns the [...slug] pattern from the response.
    await reveal('/docs/one')

    // The client predicts `slug: old` and requests the segments directly, but
    // the server rewrites /old to /docs/one and responds with the segments for
    // that param value. The client must notice, and resolve the route on the
    // server instead of requesting the same segments again.
    await reveal('/old')

    // The prefetch resolved to the rewritten page, so the navigation is
    // served from the cache.
    await actExpectingNoLoop(async () => {
      await browser.elementByCss('a[href="/old"]').click()
    }, 'no-requests')
    expect(await browser.elementById('slug').text()).toBe('docs/one')
  })

  it('keeps predicting routes that are not rewritten', async () => {
    const { requests, reveal } = await setup()
    await reveal('/docs/one')

    // The param values in the responses match the predicted ones, including
    // values that are encoded differently in a URL and in a cache key. So the
    // client never has to request a route tree for these links.
    await reveal('/docs/two')
    await reveal('/docs/caf%C3%A9,bar')

    const treeRequests = requests.filter((r) => r.segment === '/_tree')
    expect(treeRequests).toEqual([{ pathname: '/docs/one', segment: '/_tree' }])
  })
})
