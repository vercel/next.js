import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import { createRouterAct } from 'router-act'

describe('optimistic routing - query order regression', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname,
  })

  if (isNextDev) {
    // Optimistic routing is a production-build feature; in dev mode the
    // router does not have complete information about which routes
    // exist, so prediction is disabled.
    test('skipped in dev mode', () => {})
    return
  }

  // Most tests load a page without a query, so that the router knows the
  // route and predicts the next navigation to it from the URL.
  async function setupBrowser(pathname: string) {
    let act: ReturnType<typeof createRouterAct>
    // Counted for the whole test, not only inside act scopes, so that a
    // request sent late is not missed.
    const navigations: string[] = []
    const browser = await next.browser(pathname, {
      beforePageLoad(page) {
        act = createRouterAct(page)
        page.on('request', (request) => {
          const headers = request.headers()
          if (
            headers['rsc'] !== undefined &&
            headers['next-router-prefetch'] === undefined &&
            headers['next-router-segment-prefetch'] === undefined
          ) {
            navigations.push(request.url())
          }
        })
      },
    })

    async function click(id: string) {
      await act!(async () => {
        await browser.elementById(id).click()
      })
    }

    async function expectQuery(entries: Array<[string, string | string[]]>) {
      await retry(async () => {
        expect(await browser.elementById('query').text()).toBe(
          JSON.stringify(entries)
        )
      })
    }

    // Refreshing the same page must not scroll. It does if the router takes
    // the refreshed page for one with a different search.
    async function expectScrollKeptAfter(action: string) {
      await browser.eval('window.scrollTo(0, 1500)')
      const renderId = await browser.elementById('render-id').text()
      await click(action)
      await retry(async () => {
        expect(await browser.elementById('render-id').text()).not.toBe(renderId)
      })
      expect(await browser.eval('window.scrollY')).toBe(1500)
    }

    return {
      browser,
      act: act!,
      click,
      expectQuery,
      expectScrollKeptAfter,
      navigations,
    }
  }

  const TAB_FROM: Array<[string, string]> = [
    ['tab', 'x'],
    ['from', '1'],
  ]
  const FROM_TAB: Array<[string, string]> = [
    ['from', '1'],
    ['tab', 'x'],
  ]

  it('does not refetch when a rewrite only reorders the keys', async () => {
    const { click, expectQuery, navigations } = await setupBrowser(
      '/query-order-reorder'
    )
    await click('tab-from')
    // A refetch would have been sent before this content could appear.
    await expectQuery(FROM_TAB)
    expect(navigations).toHaveLength(1)
  })

  it('refetches when a rewrite reorders the values of a key', async () => {
    const { click, expectQuery, navigations } = await setupBrowser(
      '/query-order-values'
    )
    await click('repeated')
    await expectQuery([['a', ['2', '1']]])
    expect(navigations).toHaveLength(2)
  })

  it('refetches when a rewrite adds a key', async () => {
    const { click, expectQuery, navigations } =
      await setupBrowser('/query-order-extra')
    await click('tab-from')
    await expectQuery([...TAB_FROM, ['extra', '1']])
    expect(navigations).toHaveLength(2)
  })

  it('requests again when a navigation only reorders the keys', async () => {
    const { click, expectQuery, navigations } = await setupBrowser(
      '/query-order-untouched'
    )
    await click('tab-from')
    await expectQuery(TAB_FROM)
    await click('from-tab')
    await expectQuery(FROM_TAB)
    expect(navigations).toHaveLength(2)
  })

  it('updates the page when a navigation reorders the keys of the initial URL', async () => {
    const { click, expectQuery } = await setupBrowser(
      '/query-order-reverse?tab=x&from=1'
    )
    await expectQuery(FROM_TAB)
    await click('from-tab')
    await expectQuery(TAB_FROM)
    await click('tab-from')
    await expectQuery(FROM_TAB)
  })

  it('uses the redirected URL when a redirect only reorders the keys', async () => {
    const { browser, click, expectQuery, expectScrollKeptAfter } =
      await setupBrowser('/query-order-redirect')
    await click('tab-from')
    await expectQuery(FROM_TAB)
    await retry(async () => {
      expect(new URL(await browser.url()).search).toBe('?from=1&tab=x')
    })
    await expectScrollKeptAfter('refresh')
  })

  it('sends one navigation request when a Server Action redirects to a reordered URL', async () => {
    // Starts on another route, so that the redirect is the first visit to the
    // reordered page.
    const { browser, click, expectQuery, navigations } =
      await setupBrowser('/query-order-other')
    await click('redirect-action')
    // A second request would have been sent before this content could appear.
    await expectQuery(FROM_TAB)
    expect(new URL(await browser.url()).search).toBe('?tab=x&from=1')
    // The action request itself is not counted.
    expect(navigations).toHaveLength(1)
  })

  it.each([
    ['the first navigation to the route', false],
    ['a navigation to a reordered URL', true],
  ])('uses a full prefetch of a reordered URL for %s', async (_, navigate) => {
    const { browser, act, click, expectQuery } = await setupBrowser(
      '/query-order-reorder'
    )
    if (navigate) {
      await click('tab-from')
      await expectQuery(FROM_TAB)
    }

    const href = '/query-order-reorder?tab=y&from=1'
    await act(async () => {
      await browser.elementByCss(`input[data-link-accordion="${href}"]`).click()
    })
    await act(async () => {
      await browser.elementByCss(`a[href="${href}"]`).click()
    }, 'no-requests')
    await expectQuery([
      ['from', '1'],
      ['tab', 'y'],
    ])
  })

  it('reuses a reordered page within its stale time', async () => {
    const { browser, act, click, expectQuery } = await setupBrowser(
      '/query-order-stale-time'
    )
    await click('stale-time')
    await expectQuery(FROM_TAB)
    const renderId = await browser.elementById('render-id').text()

    await click('other')
    await browser.elementById('other-page')

    await act(async () => {
      await browser.elementById('stale-time').click()
    }, 'no-requests')
    await expectQuery(FROM_TAB)
    expect(await browser.elementById('render-id').text()).toBe(renderId)
  })

  it.each(['refresh', 'revalidate'])(
    'keeps the scroll position after a %s action on a reordered URL',
    async (action) => {
      const { click, expectQuery, expectScrollKeptAfter } = await setupBrowser(
        '/query-order-reorder'
      )
      await click('tab-from')
      await expectQuery(FROM_TAB)
      await expectScrollKeptAfter(action)
    }
  )
})
