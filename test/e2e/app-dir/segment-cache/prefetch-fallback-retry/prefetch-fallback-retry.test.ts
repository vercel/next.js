import { FileRef, nextTestSetup } from 'e2e-utils'
import { join } from 'node:path'
import type * as Playwright from 'playwright'
import { createRouterAct } from 'router-act'
import { retry } from 'next-test-utils'

describe('segment cache prefetch fallback retry', () => {
  const { next, isNextDev, isNextDeploy } = nextTestSetup({
    files: __dirname,
    overrideFiles: {
      'incremental-cache-handler.js': new FileRef(
        join(__dirname, '../isr-fallback-cache-handler.js')
      ),
    },
  })
  // Deploy mode exclusion: This suite requires direct observation and control
  // of local ISR cache state and background regeneration.
  if (isNextDev || isNextDeploy) {
    // Prefetching is disabled in dev, and the recovery test relies on
    // observing ISR cache state and background regeneration, which aren't
    // controllable in minimal/deploy mode.
    it('disabled in development / deployment', () => {})
    return
  }

  async function startBrowserWithFakeClock(url: string) {
    let page!: Playwright.Page
    const startDate = Date.now()
    const browser = await next.browser(url, {
      async beforePageLoad(p: Playwright.Page) {
        page = p
        await page.clock.install()
        await page.clock.setFixedTime(startDate)
      },
    })
    const act = createRouterAct(page)
    return { browser, page, act }
  }

  it('does not retry a prefetch that received a concrete (non-fallback) response', async () => {
    const { browser, page, act } = await startBrowserWithFakeClock('/')

    // The static route is prerendered at build time (generateStaticParams
    // enumerates `1`), so the prefetch receives a concrete response that is
    // not marked as a fallback.
    await act(async () => {
      await browser
        .elementByCss('input[data-link-accordion="/static-posts/1"]')
        .click()
    })

    // No retry should fire for a concrete response, even after advancing well
    // past the retry interval.
    await act(async () => {
      await page.clock.fastForward(5000)
    }, 'no-requests')
  })

  it('does not retry a fallback shell for a route that can never be upgraded', async () => {
    const { browser, page, act } = await startBrowserWithFakeClock('/')

    // This route has no generateStaticParams, so its fallback shell can never
    // be upgraded to a concrete version. The prefetch still serves the shell,
    // but it must NOT be flagged as a fallback — so the client never retries.
    await act(async () => {
      await browser
        .elementByCss('input[data-link-accordion="/no-static-params/1"]')
        .click()
    })

    // Because the shell wasn't flagged as an upgradeable fallback, no retry
    // fires even after advancing past the retry interval.
    await act(async () => {
      await page.clock.fastForward(5000)
    }, 'no-requests')
  })

  it('picks up the upgraded version on retry once the server regenerates the ISR entry', async () => {
    const { browser, page, act } = await startBrowserWithFakeClock('/')

    // The route-tree request can finish regenerating the ISR entry before
    // the segment request arrives. Keep serving the fallback for both.
    const logStart = next.cliOutput.length
    await page.setExtraHTTPHeaders({ 'x-test-force-fallback': '1' })
    await act(async () => {
      await browser
        .elementByCss('input[data-link-accordion="/posts/recovery"]')
        .click()
    })

    // Let the client see the upgraded entry only after the server stored it.
    await retry(async () => {
      expect(next.cliOutput.slice(logStart)).toMatch(
        /Stored upgraded ISR entry .*\/posts\/recovery\b/
      )
    })
    await page.setExtraHTTPHeaders({})
    await act(
      async () => {
        await page.clock.fastForward(2000)
      },
      { includes: 'Post body for recovery', kind: 'static' }
    )
  })

  it('retries a static fallback prefetch a bounded number of times, then stops', async () => {
    const { browser, page, act } = await startBrowserWithFakeClock('/')
    await page.setExtraHTTPHeaders({ 'x-test-force-fallback': '1' })

    let staticRequests = 0
    let runtimeRequests = 0
    page.on('request', (request) => {
      if (new URL(request.url()).pathname !== '/posts/retry-limit') {
        return
      }
      const headers = request.headers()
      const segmentKey = headers['next-router-segment-prefetch']
      if (segmentKey !== undefined && segmentKey !== '/_tree') {
        staticRequests++
      }
      if (headers['next-router-prefetch'] === '2') {
        runtimeRequests++
      }
    })

    await act(async () => {
      await browser
        .elementByCss('input[data-link-accordion="/posts/retry-limit"]')
        .click()
    })

    // The next retry timer starts after the previous response is processed.
    // Flush each response before advancing the clock to the next retry.
    for (let i = 0; i < 3; i++) {
      expect(staticRequests).toBe(i + 1)
      expect(runtimeRequests).toBe(0)
      await act(async () => {
        await page.clock.fastForward(2000)
      })
    }

    // After the initial request and three retries, the client sends one
    // runtime prefetch, then stops.
    expect(staticRequests).toBe(4)
    expect(runtimeRequests).toBe(1)
    await act(async () => {
      await page.clock.fastForward(20000)
    }, 'no-requests')
  })

  it('sends a runtime prefetch right away when a static prefetch fails', async () => {
    const { browser, page, act } = await startBrowserWithFakeClock('/')

    // Fails the page's static segment prefetches with a server error. The
    // first one is held until the second act scope is listening for what
    // comes after it.
    let onStaticRequest = () => {}
    const staticRequestReceived = new Promise<void>((resolve) => {
      onStaticRequest = resolve
    })
    let releaseStaticRequest = () => {}
    const staticRequestReleased = new Promise<void>((resolve) => {
      releaseStaticRequest = resolve
    })
    let failedRequestCount = 0
    const failStaticRequests = async (route: Playwright.Route) => {
      const request = route.request()
      const segmentKey = request.headers()['next-router-segment-prefetch']
      if (
        segmentKey !== undefined &&
        segmentKey !== '/_tree' &&
        new URL(request.url()).pathname === '/static-posts/1'
      ) {
        failedRequestCount++
        onStaticRequest()
        await staticRequestReleased
        await route.fulfill({ status: 500, body: '' })
        return
      }
      await route.fallback()
    }

    await act(async () => {
      // Added inside each act scope, so it runs before router-act's handler.
      await page.route('**/*', failStaticRequests)
      await browser
        .elementByCss('input[data-link-accordion="/static-posts/1"]')
        .click()
    })
    await staticRequestReceived

    // The static request delivered nothing, so the runtime request goes out
    // right away instead of waiting for the failure to expire.
    await act(
      async () => {
        await page.route('**/*', failStaticRequests)
        releaseStaticRequest()
      },
      { includes: 'Static post 1', kind: 'runtime' }
    )

    // The failed entries are still backing off, and the runtime request
    // filled them, so nothing else is sent.
    await act(async () => {
      await page.clock.fastForward(5000)
    }, 'no-requests')
    expect(failedRequestCount).toBe(1)
  })
})
