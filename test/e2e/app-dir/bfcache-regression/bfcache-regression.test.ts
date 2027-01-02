import { nextTestSetup } from 'e2e-utils'
import { assertNoConsoleErrors, retry } from 'next-test-utils'
import type { Page } from 'playwright'
import { createRouterAct } from 'router-act'

describe('bfcache-regression', () => {
  const { next, isTurbopack } = nextTestSetup({
    files: __dirname,
  })

  // @force-gate prefetching
  describe('full prefetch after a shallow pathname change and refresh', () => {
    for (const method of ['back', 'push']) {
      it(`restores the original page on ${method}`, async () => {
        let page!: Page
        const browser = await next.browser('/', {
          beforePageLoad(p: Page) {
            page = p
          },
        })
        const act = createRouterAct(page)

        // The refresh requests /target-page with the tree for /. Its response
        // leaves the BFCache entry for / without any page data.
        await browser.eval("history.pushState(null, '', '/target-page')")
        await act(async () => {
          await browser.eval('window.next.router.refresh()')
        })
        expect(await browser.elementByCss('h2').text()).toBe('Target Page')

        // A full prefetch can source its data from the BFCache.
        await act(async () => {
          await browser.elementById('toggle-home').click()
        })
        if (method === 'back') {
          await browser.elementById('toggle-home').click()
          await browser.back()
        } else {
          // The prefetch requested the page instead of reusing the BFCache
          // entry, so the navigation needs no further request.
          await act(async () => {
            await browser.elementByCss('a[href="/"]').click()
          }, 'no-requests')
        }
        await retry(async () => {
          expect(await browser.hasElementByCss('#count')).toBe(true)
        })
        expect(new URL(await browser.url()).pathname).toBe('/')
      })
    }
  })

  // Development documents are served with `no-store`, so a back navigation
  // re-fetches the page instead of restoring it from the browser's HTTP cache.
  // A restored document would re-execute the page scripts while React's debug
  // channel has no data for its request id, which blocks hydration and leaves
  // the page without interactivity.
  it('should preserve interactivity after navigating back from another page via MPA navigation', async () => {
    // In webpack dev, compiling a new route on demand while another page is
    // open triggers an HMR cycle that has no Fast Refresh boundary, surfacing
    // a "performing full reload" warning on the open page. Warm up the target
    // page in parallel with the browser load so it's already compiled by the
    // time we click the link.
    const [browser] = await Promise.all([
      next.browser('/', { pushErrorAsConsoleLog: true }),
      !isTurbopack ? next.render('/target-page').catch(() => {}) : null,
    ])

    // Verify initial state and that the counter is interactive.
    await browser.elementById('increment').click()

    await retry(async () => {
      expect(await browser.elementById('count').text()).toBe('Count: 1')
    })

    // Navigate away to another page by clicking the link (full page
    // navigation, not a client-side navigation).
    await browser.elementByCss('a[href="/target-page"]').click()

    expect(await (await browser.elementByCss('h2')).text()).toBe('Target Page')

    // Navigate back (simulates clicking the browser back button).
    await browser.back()

    // After navigating back, the page should be interactive.
    await retry(async () => {
      expect(await browser.elementById('count').text()).toBe('Count: 0')
    })

    await browser.elementById('increment').click()

    await retry(async () => {
      expect(await browser.elementById('count').text()).toBe('Count: 1')
    })

    await assertNoConsoleErrors(browser)
  })
})
