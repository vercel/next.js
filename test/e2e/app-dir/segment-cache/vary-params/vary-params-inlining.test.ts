import { nextTestSetup } from 'e2e-utils'
import type * as Playwright from 'playwright'
import { createRouterAct } from 'router-act'
import { retry } from 'next-test-utils'

/**
 * Vary params with prefetch inlining and Partial Prefetching on: the prefetch
 * skips what the navigation keeps, even when a kept segment shares a
 * response with one the navigation replaces.
 */
describe('segment cache - vary params with prefetch inlining', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname,
    env: { VARY_PARAMS_PREFETCH_INLINING: '1' },
  })

  if (isNextDev) {
    test('prefetch hints are only computed during build', () => {})
    return
  }

  // @gate ledgers
  it('does not send a runtime prefetch for an inlined head the navigation would keep', async () => {
    // Only the public group is prerendered at build time. Wait until b in
    // the private group has been rendered, so its static prefetch has a head
    // that read cookies.
    {
      let warmupPage!: Playwright.Page
      const warmupBrowser = await next.browser(
        '/navigation-reuse/kept-inlined-head/private/a',
        {
          beforePageLoad(p: Playwright.Page) {
            warmupPage = p
          },
        }
      )
      const warmupAct = createRouterAct(warmupPage)
      let attemptCount = 0
      await retry(
        async () => {
          if (attemptCount++ > 0) {
            await warmupBrowser.refresh()
          }
          await warmupAct(async () => {
            await warmupBrowser
              .elementByCss(
                'input[data-link-accordion="/navigation-reuse/kept-inlined-head/private/b"]'
              )
              .click()
          }, [{ includes: 'Kept head page id: b', kind: 'static' }])
        },
        10_000,
        1_000,
        'wait for ISR prerender to finish'
      )
      await warmupBrowser.close()
    }

    let page!: Playwright.Page
    const startDate = Date.now()
    const browser = await next.browser(
      '/navigation-reuse/kept-inlined-head/private/a',
      {
        async beforePageLoad(p: Playwright.Page) {
          page = p
          await page.clock.install()
          await page.clock.setFixedTime(startDate)
        },
      }
    )
    const act = createRouterAct(page, { includeAppShellRequests: true })
    expect(await browser.eval('document.title')).toBe('Kept head for guest')

    // The initial load wrote the head into the prefetch cache, keyed so that
    // every id can reuse it. Let that expire, so nothing in the cache can
    // serve the head anymore.
    await page.clock.setFixedTime(startDate + 60 * 60 * 1000)

    // The page read the id, so it's prefetched, and b's head arrives in its
    // response. That head read cookies, so on its own it would need a
    // runtime prefetch. But it didn't read the id, and the navigation keeps
    // the current head, so it isn't requested.
    await act(async () => {
      await browser
        .elementByCss(
          'input[data-link-accordion="/navigation-reuse/kept-inlined-head/private/b"]'
        )
        .click()
    }, [{ includes: '', kind: 'runtime', block: 'reject' }])

    // The navigation keeps the head.
    await act(async () => {
      await browser
        .elementByCss('a[href="/navigation-reuse/kept-inlined-head/private/b"]')
        .click()
    }, [{ includes: 'Kept head navigation content' }])
    expect(await browser.elementById('page-id').text()).toBe(
      'Kept head page id: b'
    )
    expect(await browser.eval('document.title')).toBe('Kept head for guest')
  })

  // The layout and page are static, so their vary params come from the
  // prerender, with or without Ledgers.
  it('prefetches a replaced layout inlined into a page the navigation would keep', async () => {
    let act: ReturnType<typeof createRouterAct>
    const browser = await next.browser('/navigation-reuse/inlined-parent/a', {
      beforePageLoad(p: Playwright.Page) {
        act = createRouterAct(p)
      },
    })
    expect(await browser.elementById('layout-id').text()).toBe(
      'Inlined layout id: a'
    )

    // The layout read the param, so the navigation replaces it. It's inlined
    // into the page's response, so it's prefetched through the page, even
    // though the navigation keeps the page.
    await act(async () => {
      await browser
        .elementByCss(
          'input[data-link-accordion="/navigation-reuse/inlined-parent/b"]'
        )
        .click()
    }, [{ includes: 'Inlined layout id: b' }])

    // The prefetch has everything the navigation needs.
    await act(async () => {
      await browser
        .elementByCss('a[href="/navigation-reuse/inlined-parent/b"]')
        .click()
    }, 'no-requests')
    expect(await browser.elementById('layout-id').text()).toBe(
      'Inlined layout id: b'
    )
    expect(await browser.elementById('kept-page').text()).toBe(
      'Kept page below the inlined layout'
    )
  })

  // @gate ledgers
  it('prefetches a replaced head inlined into a page the navigation would keep', async () => {
    let act: ReturnType<typeof createRouterAct>
    const browser = await next.browser(
      '/navigation-reuse/inlined-head-param/a',
      {
        beforePageLoad(p: Playwright.Page) {
          act = createRouterAct(p)
        },
      }
    )
    expect(await browser.eval('document.title')).toBe('Inlined head param: a')

    // Only the metadata read the param, so the navigation keeps the page and
    // replaces the head. The head is inlined into the page's response, so
    // it's prefetched through the page.
    await act(async () => {
      await browser
        .elementByCss(
          'input[data-link-accordion="/navigation-reuse/inlined-head-param/b"]'
        )
        .click()
    }, [{ includes: 'Inlined head param: b' }])

    // The prefetch has everything the navigation needs.
    await act(async () => {
      await browser
        .elementByCss('a[href="/navigation-reuse/inlined-head-param/b"]')
        .click()
    }, 'no-requests')
    expect(await browser.eval('document.title')).toBe('Inlined head param: b')
  })
})
