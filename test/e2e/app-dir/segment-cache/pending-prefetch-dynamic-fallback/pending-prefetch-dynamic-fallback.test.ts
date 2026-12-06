import { nextTestSetup } from 'e2e-utils'
import type * as Playwright from 'playwright'
import { retry } from 'next-test-utils'

// Regression test for vercel/next.js#102906: navigating to an on-demand ISR
// page while its per-segment prefetch is still in flight must not render a
// blank page segment when the server does not serve per-segment responses
// for the route (as Vercel does for on-demand ISR pages: it returns a full
// route payload instead of a per-segment response, so the prefetch is
// rejected). The navigation must fall back to its own dynamic request.
// @force-gate prefetching
describe('pending per-segment prefetch falls back to a dynamic request', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname,
  })
  if (isNextDev) {
    // Prefetching is disabled in dev, so the segment prefetch this test
    // relies on never fires.
    it('disabled in development', () => {})
    return
  }

  it('renders the destination instead of a blank segment', async () => {
    let page!: Playwright.Page
    // Resolves when the segment prefetch request for the fresh route is
    // observed, so the test can click while it is still in flight.
    let prefetchSeenResolve!: () => void
    const prefetchSeen = new Promise<void>((resolve) => {
      prefetchSeenResolve = resolve
    })
    const browser = await next.browser('/', {
      async beforePageLoad(p: Playwright.Page) {
        page = p
        // Simulate a server that does not serve per-segment responses:
        // hold the segment prefetch and answer it with a full route
        // payload (no `x-nextjs-postponed` header), so the client
        // rejects it, exactly as Vercel does for on-demand ISR pages.
        await page.route('**/fresh-*', async (route) => {
          const req = route.request()
          if (!req.headers()['next-router-segment-prefetch']) {
            await route.continue()
            return
          }
          prefetchSeenResolve()
          // Hold the response so the click definitely happens while the
          // prefetch is still pending.
          await new Promise((resolve) => setTimeout(resolve, 3000))
          let body = ''
          try {
            const pathname = new URL(req.url()).pathname
            const res = await next.fetch(pathname, {
              headers: { RSC: '1' },
            })
            body = await res.text()
          } catch {
            // The body is never decoded for a rejected prefetch; an empty
            // body still triggers the rejection.
          }
          await route.fulfill({
            status: 200,
            headers: {
              'content-type': 'text/x-component',
            },
            body,
          })
        })
      },
    })

    // Wait until the segment prefetch for the fresh route is in flight.
    await prefetchSeen

    // Click the link while the prefetch is still pending.
    await browser.elementByCss('#fresh-link').click()

    // The destination must render its content. Before the fix, the
    // navigation committed with a blank segment and never recovered,
    // because no dynamic request was sent for the pending segment.
    await retry(async () => {
      expect(await browser.elementById('page-heading').text()).toContain(
        'Page: /fresh-'
      )
    })
  })
})
