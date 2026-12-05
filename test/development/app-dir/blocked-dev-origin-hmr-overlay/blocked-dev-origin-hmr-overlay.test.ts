import type { Page } from 'playwright'
import { nextTestSetup } from 'e2e-utils'
import type { Playwright } from 'next-webdriver'
import {
  getRedboxTotalErrorCount,
  openRedbox,
  retry,
  waitForNoRedbox,
  waitForRedbox,
} from 'next-test-utils'

const ALLOWED_DEV_ORIGINS_DOCS =
  'https://nextjs.org/docs/app/api-reference/config/next-config-js/allowedDevOrigins'

// Mirrors WEB_SOCKET_MAX_RECONNECTIONS in packages/next/src/lib/constants.ts:
// the dev client reloads the page once it has failed this many reconnects.
const WEB_SOCKET_MAX_RECONNECTIONS = 12
// The longest delay the dev client waits between reconnect attempts.
const MAX_RECONNECT_BACKOFF_MS = 5_000

const ROUTES = [
  { router: 'App Router', pathname: '/' },
  { router: 'Pages Router', pathname: '/legacy' },
] as const

/**
 * Makes every HMR WebSocket fail before it opens, without touching the dev
 * server. This simulates a proxy or tunnel that doesn't forward WebSocket
 * upgrades, for a host that the dev server does allow.
 */
async function failHmrWebSockets(page: Page) {
  await page.addInitScript(() => {
    const NativeWebSocket = window.WebSocket
    class FailingHmrWebSocket extends NativeWebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        const isHmr = String(url).includes('/_next/hmr')
        // Point HMR sockets at a port nothing listens on, so the browser fails
        // the connection on its own, just like a rejected upgrade.
        super(isHmr ? 'ws://127.0.0.1:1/_next/hmr' : url, protocols)
      }
    }
    window.WebSocket = FailingHmrWebSocket
  })
}

/**
 * Makes only the first HMR WebSocket attempt fail, so the next reconnect
 * succeeds. Counts the sockets that opened in `window.__HMR_SOCKET_OPENS`.
 */
async function failFirstHmrWebSocket(page: Page) {
  await page.addInitScript(() => {
    const NativeWebSocket = window.WebSocket
    const w = window as unknown as { __HMR_SOCKET_OPENS: number }
    w.__HMR_SOCKET_OPENS = 0
    let attempts = 0
    class FailFirstHmrWebSocket extends NativeWebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        const isHmr = String(url).includes('/_next/hmr')
        const fail = isHmr && attempts++ === 0
        super(fail ? 'ws://127.0.0.1:1/_next/hmr' : url, protocols)
        if (isHmr) {
          this.addEventListener('open', () => {
            w.__HMR_SOCKET_OPENS++
          })
        }
      }
    }
    window.WebSocket = FailFirstHmrWebSocket
  })
}

/**
 * Counts failed HMR WebSocket connections in `window.__HMR_SOCKET_FAILURES`
 * without changing how they connect.
 */
async function countHmrWebSocketFailures(page: Page) {
  await page.addInitScript(() => {
    const NativeWebSocket = window.WebSocket
    const w = window as unknown as { __HMR_SOCKET_FAILURES: number }
    w.__HMR_SOCKET_FAILURES = 0
    class CountingWebSocket extends NativeWebSocket {
      constructor(url: string | URL, protocols?: string | string[]) {
        super(url, protocols)
        if (String(url).includes('/_next/hmr')) {
          this.addEventListener('close', () => {
            w.__HMR_SOCKET_FAILURES++
          })
        }
      }
    }
    window.WebSocket = CountingWebSocket
  })
}

async function expectMounted(browser: Playwright) {
  await retry(async () => {
    expect(await browser.elementByCss('#mounted').text()).toBe('Hydrated')
  })
}

async function expectInteractive(browser: Playwright) {
  await browser.elementByCss('#increment').click()
  await retry(async () => {
    expect(await browser.elementByCss('#increment').text()).toBe('Clicks: 1')
  })
}

async function expectHydrated(browser: Playwright) {
  await expectMounted(browser)
  await expectInteractive(browser)
}

/** The open error overlay covers the page, so close it before clicking. */
async function closeRedbox(browser: Playwright) {
  await browser.keydown('Escape')
  await browser.locateRedbox().waitFor({ state: 'hidden' })
}

async function getRedboxText(browser: Playwright) {
  return browser.locateRedbox().innerText()
}

/**
 * The docs link must be visible without expanding the message: the overlay
 * collapses tall messages behind "Show More".
 */
async function expectVisibleDocsLink(browser: Playwright) {
  const redbox = browser.locateRedbox()
  expect(await redbox.getByText('Show More').count()).toBe(0)
  expect(
    await redbox
      .locator(`a[href="${ALLOWED_DEV_ORIGINS_DOCS}"]`)
      .first()
      .isVisible()
  ).toBe(true)
}

describe('blocked-dev-origin-hmr-overlay', () => {
  describe('with the default dev-origin allowlist', () => {
    const { next } = nextTestSetup({
      files: __dirname,
    })

    function openOnNumericLoopback(
      pathname: string,
      options: { beforePageLoad?: (page: Page) => Promise<void> } = {}
    ) {
      return next.browser(pathname, {
        baseUrl: `http://127.0.0.1:${next.appPort}`,
        // Hydration must not depend on the HMR WebSocket, but don't let the
        // harness wait for it; the assertions below check it explicitly.
        waitHydration: false,
        ...options,
      })
    }

    describe.each(ROUTES)('$router', ({ pathname }) => {
      it('shows the blocked-origin error and still hydrates on a host that is not allowed', async () => {
        const pageErrors: string[] = []
        const browser = await openOnNumericLoopback(pathname, {
          async beforePageLoad(page) {
            page.on('pageerror', (error) => {
              pageErrors.push(error.message)
            })
          },
        })

        await expectMounted(browser)
        await waitForRedbox(browser)

        // No other error, e.g. a hydration mismatch.
        expect(await getRedboxTotalErrorCount(browser)).toBe(1)
        const text = await getRedboxText(browser)
        expect(text).toContain('127.0.0.1')
        expect(text).toContain('allowedDevOrigins')
        expect(text).toContain("allowedDevOrigins: ['127.0.0.1']")
        expect(text).toMatch(/only add hosts you trust/i)
        await expectVisibleDocsLink(browser)

        await closeRedbox(browser)
        await expectInteractive(browser)
        expect(pageErrors).toEqual([])
      })

      it('hydrates without an error on localhost', async () => {
        const browser = await next.browser(pathname)

        await expectHydrated(browser)
        await waitForNoRedbox(browser)
      })

      it('shows a generic error when the HMR WebSocket cannot connect on an allowed host', async () => {
        const browser = await next.browser(pathname, {
          waitHydration: false,
          beforePageLoad: failHmrWebSockets,
        })

        await expectMounted(browser)
        await waitForRedbox(browser)

        expect(await getRedboxTotalErrorCount(browser)).toBe(1)
        const text = await getRedboxText(browser)
        expect(text).toMatch(/HMR WebSocket/i)
        expect(text).not.toContain("allowedDevOrigins: ['localhost']")
        await expectVisibleDocsLink(browser)

        await closeRedbox(browser)
        await expectInteractive(browser)
      })

      it('does not reload the page when the HMR WebSocket never connected', async () => {
        let page: Page | undefined
        let loads = 0
        const browser = await openOnNumericLoopback(pathname, {
          async beforePageLoad(p) {
            page = p
            await countHmrWebSocketFailures(p)
            await p.clock.install()
            p.on('load', () => {
              loads++
            })
          },
        })

        await expectMounted(browser)
        await waitForRedbox(browser)
        await browser.eval('window.__BLOCKED_HMR_MARKER = true')

        // Drive the reconnect backoff one attempt at a time: each attempt fails
        // asynchronously in real time, and only then schedules the next one on
        // the fake clock. Go past the attempt that would have triggered a reload.
        const attemptsPastReloadThreshold = WEB_SOCKET_MAX_RECONNECTIONS + 2
        for (
          let failures = 1;
          failures <= attemptsPastReloadThreshold;
          failures++
        ) {
          // Wait until this attempt failed, so its retry timer is scheduled.
          // After a reload the marker is gone and the loop ends early.
          const reloaded = await retry(async () => {
            const state = await browser.eval(
              '({ marker: window.__BLOCKED_HMR_MARKER === true, failures: window.__HMR_SOCKET_FAILURES })'
            )
            if (!state.marker) {
              return true
            }
            expect(state.failures).toBeGreaterThanOrEqual(failures)
            return false
          })
          if (reloaded) {
            break
          }
          await page!.clock.runFor(MAX_RECONNECT_BACKOFF_MS)
        }

        expect(await browser.eval('window.__BLOCKED_HMR_MARKER')).toBe(true)
        expect(loads).toBe(1)
        await waitForRedbox(browser)
      })
    })
  })

  describe('when the HMR WebSocket connects after a failed first attempt', () => {
    const { next } = nextTestSetup({
      files: __dirname,
    })

    it('keeps the App Router working without new errors', async () => {
      const pageErrors: string[] = []
      const browser = await next.browser('/', {
        waitHydration: false,
        async beforePageLoad(page) {
          await failFirstHmrWebSocket(page)
          page.on('pageerror', (error) => {
            pageErrors.push(error.message)
          })
        },
      })

      await expectMounted(browser)
      await waitForRedbox(browser)
      expect(await getRedboxText(browser)).toMatch(/HMR WebSocket/i)
      await closeRedbox(browser)

      // The client retries after its 1s backoff, and that attempt connects.
      await retry(async () => {
        expect(await browser.eval('window.__HMR_SOCKET_OPENS')).toBe(1)
      })

      await expectInteractive(browser)
      await browser.elementByCss('#to-other').click()
      await retry(async () => {
        expect(await browser.elementByCss('#other').text()).toBe('Other page')
      })

      // Only the original connection error is reported.
      await openRedbox(browser)
      expect(await getRedboxTotalErrorCount(browser)).toBe(1)
      expect(pageErrors).toEqual([])
    })
  })

  describe('with the host in allowedDevOrigins', () => {
    const { next } = nextTestSetup({
      files: __dirname,
      nextConfig: {
        allowedDevOrigins: ['127.0.0.1'],
      },
    })

    describe.each(ROUTES)('$router', ({ pathname }) => {
      it('hydrates without an error', async () => {
        const browser = await next.browser(pathname, {
          baseUrl: `http://127.0.0.1:${next.appPort}`,
        })

        await expectHydrated(browser)
        await waitForNoRedbox(browser)
      })
    })
  })
})
