import {
  isNextDev,
  type NextInstance,
  type Playwright as NextBrowser,
} from 'e2e-utils'
import { assertNoConsoleErrors } from 'next-test-utils'
import type * as Playwright from 'playwright'

export function setupInstantNavigationTesting() {
  // The browser and full-document navigation requests for the currently running
  // test. openPage populates these so a shared afterEach can assert there were no
  // console errors (e.g. a failed hydration) and individual tests can assert that
  // releasing the instant lock resolves client-side instead of hard reloading.
  let activeBrowser: NextBrowser | undefined
  const navigationRequests: string[] = []

  /**
   * Opens a browser and returns the underlying Playwright Page instance.
   *
   * We use this pattern so our test assertions look as close as possible to
   * what users would write with the actual Playwright helper package. The
   * Next.js test infra wraps Playwright with its own BrowserInterface, but
   * the Instant Navigation Testing API is designed to work with native Playwright.
   */
  async function openPage(
    next: NextInstance,
    url: string,
    options?: { cookies?: Array<{ name: string; value: string }> }
  ): Promise<Playwright.Page> {
    let page: Playwright.Page
    navigationRequests.length = 0
    activeBrowser = await next.browser(url, {
      // Surface uncaught page errors (e.g. a failed hydration) as console logs so
      // assertNoConsoleErrors fails the test on them.
      pushErrorAsConsoleLog: true,
      beforePageLoad(p) {
        page = p
        // Record full-document navigations so tests can assert that releasing the
        // instant lock does not trigger a hard reload.
        p.on('request', (request) => {
          if (request.isNavigationRequest()) {
            navigationRequests.push(new URL(request.url()).pathname)
          }
        })
        if (options?.cookies) {
          const { hostname } = new URL(next.url)
          p.context().addCookies(
            options.cookies.map((c) => ({
              ...c,
              domain: hostname,
              path: '/',
            }))
          )
        }
      },
    })
    // Lower the per-action timeout below jest's 60s test timeout so a stalling
    // waitFor fails with its own locator (naming the element that never appeared)
    // instead of a bare test-level timeout that hides which assertion hung.
    page.setDefaultTimeout(20_000)
    return page
  }

  afterEach(async () => {
    if (activeBrowser) {
      // Console-error checking targets production minified React errors (e.g. a
      // failed hydration on deploy, which is how the instant bootstrap regression
      // surfaced). Development legitimately logs warnings here (such as a
      // blocking-route prerender insight), so only assert in production.
      if (!isNextDev) {
        await assertNoConsoleErrors(activeBrowser)
      }
      activeBrowser = undefined
    }
  })

  return { openPage, navigationRequests }
}
