import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// @force-gate prefetching
describe('cross-origin prefetch', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('keeps the flight prefetch on the app origin for an href with a repeated slash', async () => {
    const externalHost = 'next-data-api-endpoint.vercel.app'
    const appOrigin = new URL(next.url).origin
    const flightRequests: {
      url: string
      method: string
      headers: Record<string, string>
    }[] = []
    // The href `/t/..//<externalHost>/api/allowed-cross-origin` resolves to a
    // same-origin URL whose pathname is `//<externalHost>/api/...`. The
    // prefetch must request that pathname on the app's origin. It must never
    // reach <externalHost>, even though the pathname looks like a
    // scheme-relative URL. User-controlled values in search params are valid
    // application code and must be supported.
    await next.browser(
      `/?tag=${encodeURIComponent(`..//${externalHost}/api/allowed-cross-origin`)}`,
      {
        beforePageLoad(page) {
          page.on('request', (request) => {
            const headers = request.headers()
            if (headers['rsc'] === '1') {
              flightRequests.push({
                url: request.url(),
                method: request.method(),
                headers,
              })
            }
          })
        },
      }
    )

    // The prefetch is issued after hydration. Wait for it, so the assertions
    // below run against the request that was actually sent.
    await retry(async () => {
      expect(flightRequests.length).toBeGreaterThanOrEqual(1)
    })

    const prefetchUrl = new URL(flightRequests[0].url)
    expect(prefetchUrl.origin).toBe(appOrigin)
    expect(prefetchUrl.pathname).toBe(
      `//${externalHost}/api/allowed-cross-origin`
    )
    expect(prefetchUrl.searchParams.has('_rsc')).toBe(true)
    expect(flightRequests[0]).toEqual({
      url: expect.any(String),
      method: 'GET',
      // The exact shape isn't relevant.
      headers: expect.objectContaining({
        rsc: '1',
        'next-router-segment-prefetch': '/_tree',
        'next-router-prefetch': '1',
      }),
    })

    // No flight request, including redirect hops, may leave the app's origin.
    for (const flightRequest of flightRequests) {
      expect(new URL(flightRequest.url).origin).toBe(appOrigin)
    }
  })
})
