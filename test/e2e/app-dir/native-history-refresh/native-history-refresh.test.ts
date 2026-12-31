import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import type * as Playwright from 'playwright'
import { createRouterAct } from 'router-act'

describe('native history during a refresh', () => {
  const { next } = nextTestSetup({ files: __dirname })

  async function exerciseHistoryRace(
    browser: Playwright.Page,
    lateHistory: 'pushState' | 'back'
  ) {
    const act = createRouterAct(browser)
    await browser.locator('#increment').click()
    await browser.locator('#push-a').click()
    await browser.locator('#push-b').click()
    await browser.locator('#refresh').waitFor({ state: 'visible' })

    await act(async () => {
      await act(async () => {
        await browser.locator('#refresh').click()
        if (lateHistory === 'pushState') {
          await browser.locator('#push-c').click()
        } else {
          await browser.evaluate(() => history.back())
          await browser.waitForURL('**/?v=a')
        }
      }, 'block')
    }, [])

    await retry(async () => {
      expect(await browser.locator('#count').textContent()).toBe('count:1')
    })
  }

  it('preserves client state when pushState runs during refresh', async () => {
    let page: Playwright.Page
    const browser = await next.browser('/', {
      beforePageLoad(p: Playwright.Page) {
        page = p
      },
    })

    await exerciseHistoryRace(page, 'pushState')
    expect(new URL(await browser.url()).search).toBe('?v=c')
  })

  // This uses HMR file patching in the Turbopack development runtime. It is
  // intentionally skipped for the production and webpack variants.
  // @force-gate dev && turbopack
  it('falls back to a document navigation after a route-tree mismatch', async () => {
    let page: Playwright.Page
    let trackingRequests = false
    const sameUrlRequests: string[] = []
    const documentNavigations: string[] = []
    const originalLayout = await next.readFile('app/layout.tsx')
    const browser = await next.browser('/?v=guard', {
      beforePageLoad(p: Playwright.Page) {
        page = p
        p.on('request', (request) => {
          const url = new URL(request.url())
          const headers = request.headers()
          if (!trackingRequests) {
            return
          }
          if (headers.rsc !== '1' || headers['next-router-prefetch'] === '1') {
            if (
              request.isNavigationRequest() &&
              url.pathname === '/' &&
              url.searchParams.get('v') === 'guard'
            ) {
              documentNavigations.push(url.href)
            }
            return
          }
          // App Router adds its deduplication key to all RSC requests.
          url.searchParams.delete('_rsc')
          if (url.pathname === '/' && url.search === '?v=guard') {
            sameUrlRequests.push(url.href)
          }
        })
      },
    })
    const act = createRouterAct(page)
    await browser.elementByCss('#guard-increment').click()
    expect(await browser.elementByCss('#guard-count').text()).toBe('count:1')

    // Always restore the real fixture, including when the fallback assertion
    // fails, so the temporary route cannot leak into subsequent tests.
    try {
      await act(async () => {
        await next.patchFile('app/layout.tsx', (content) =>
          content
            .replace(
              'Root({ children }: { children: ReactNode }',
              'Root({\n  children,\n  guard,\n}: { children: ReactNode; guard: ReactNode }'
            )
            .replace(
              '{children}',
              '<div id="guard-layout">Guard Layout</div>\n        {children}\n        {guard}'
            )
        )
      })
      await browser.waitForElementByCss('#guard-layout')
      expect(await browser.elementByCss('#guard-count').text()).toBe('count:1')

      // Count only the requests triggered by adding the unknown slot, not the
      // ordinary Fast Refresh above.
      sameUrlRequests.length = 0
      trackingRequests = true
      // Start the unknown parallel-slot HMR response. The route mismatch must
      // escape into a document navigation rather than leaving a retry loop.
      // The reducer test covers preserving mismatch tracking across an abandoned
      // same-URL retry; this HMR scenario verifies the fallback itself.
      await act(async () => {
        await next.patchFile(
          'app/@guard/default.tsx',
          'export default function Guard() { return <p id="guard">Guard</p> }'
        )
      })

      await retry(async () => {
        expect(sameUrlRequests.length).toBeGreaterThan(0)
        expect(documentNavigations).toHaveLength(1)
        expect(await browser.elementByCss('#guard-count').text()).toBe(
          'count:0'
        )
      })
      expect(await browser.elementByCss('#guard').text()).toBe('Guard')
      expect(new URL(await browser.url()).search).toBe('?v=guard')
    } finally {
      await next.patchFile('app/layout.tsx', () => originalLayout)
      await next.deleteFile('app/@guard/default.tsx')
    }
  })

  it('preserves client state when Back runs during refresh', async () => {
    let page: Playwright.Page
    const browser = await next.browser('/', {
      beforePageLoad(p: Playwright.Page) {
        page = p
      },
    })

    await exerciseHistoryRace(page, 'back')
    expect(new URL(await browser.url()).search).toBe('?v=a')
  })
})
