import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import { createRouterAct } from 'router-act'
import type * as Playwright from 'playwright'

type Browser = Awaited<
  ReturnType<ReturnType<typeof nextTestSetup>['next']['browser']>
>

describe('native-history-refresh', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname,
  })

  const text = (browser: Browser, id: string) => browser.elementById(id).text()

  // A document load would reset both the marker and the counter.
  async function markDocument(browser: Browser) {
    await browser.eval('window.__sameDocument = true')
    await browser.elementById('counter').click()
    await retry(async () => {
      expect(await text(browser, 'counter')).toBe('1')
    })
  }

  async function expectSameDocument(browser: Browser) {
    expect(await browser.eval('window.__sameDocument === true')).toBe(true)
    expect(await text(browser, 'counter')).toBe('1')
  }

  describe.each([
    { label: 'without a rewrite', path: 'modal', rewritten: 'no' },
    { label: 'with a rewrite', path: 'rewritten-modal', rewritten: 'yes' },
  ])('intercepted modal $label', ({ path, rewritten }) => {
    it('stays open when an action revalidates after replaceState changed the list query', async () => {
      const browser = await next.browser(`/native-history-refresh/${path}`)
      const initialListRender = await text(browser, 'list-render')
      expect(await text(browser, 'list-value')).toBe('none')
      await markDocument(browser)

      await browser.elementById('replace-changed').click()
      await retry(async () => {
        expect(await text(browser, 'client-value')).toBe('changed')
      })

      await browser
        .elementByCss('a[href="/native-history-refresh/modal/items/1"]')
        .click()
      const initialModalRender = await text(browser, 'modal-render')
      // The list is retained as is, so it still has the original data.
      expect(await text(browser, 'list-render')).toBe(initialListRender)
      await browser.eval('window.scrollTo(0, 500)')

      await browser.elementById('save').click()
      await retry(async () => {
        expect(await text(browser, 'list-value')).toBe('changed')
        expect(await text(browser, 'modal-render')).not.toBe(initialModalRender)
      })
      expect(await text(browser, 'list-render')).not.toBe(initialListRender)
      expect(await text(browser, 'list-rewritten')).toBe(rewritten)
      expect(await browser.hasElementByCssSelector('#full-page')).toBe(false)
      expect(new URL(await browser.url()).pathname).toBe(
        '/native-history-refresh/modal/items/1'
      )
      expect(await browser.eval('window.scrollY')).toBe(500)
      await expectSameDocument(browser)
    })
  })

  it('refreshes a retained slot whose query was changed by replaceState', async () => {
    const browser = await next.browser('/native-history-refresh/retained/one')
    const initialRender = await text(browser, 'side-render')
    await markDocument(browser)

    await browser.elementById('replace-changed').click()
    await browser
      .elementByCss('a[href="/native-history-refresh/retained/two"]')
      .click()
    await retry(async () => {
      expect(await text(browser, 'active-page')).toBe('two')
    })
    expect(await text(browser, 'side-render')).toBe(initialRender)

    await browser.elementById('refresh').click()
    await retry(async () => {
      expect(await text(browser, 'side-value')).toBe('changed')
    })
    expect(await text(browser, 'side-render')).not.toBe(initialRender)
    expect(await text(browser, 'active-page')).toBe('two')
    await expectSameDocument(browser)

    // The refreshed slot must not be reused for a URL with another query.
    // TODO: Also check this in dev. Without Cache Components, the dev server
    // keeps the retained slot here even if nothing was refreshed.
    if (isNextDev) return
    await browser
      .elementByCss('a[href="/native-history-refresh/retained/one"]')
      .click()
    await retry(async () => {
      expect(await text(browser, 'active-page')).toBe('one')
      expect(await text(browser, 'side-value')).toBe('none')
    })
    await expectSameDocument(browser)
  })

  it('loads a new document if the changed URL no longer renders the retained slot', async () => {
    const browser = await next.browser('/native-history-refresh/retained/one')
    await markDocument(browser)

    await browser.elementById('replace-unreachable').click()
    await browser
      .elementByCss('a[href="/native-history-refresh/retained/two"]')
      .click()
    await retry(async () => {
      expect(await text(browser, 'active-page')).toBe('two')
    })
    expect(await browser.hasElementByCssSelector('#side-render')).toBe(true)

    const slotRequests: string[] = []
    browser.on('request', (request: Playwright.Request) => {
      if (request.url().includes('value=unreachable')) {
        slotRequests.push(request.url())
      }
    })
    await browser.elementById('refresh').click()
    await retry(async () => {
      expect(await browser.eval('window.__sameDocument === true')).toBe(false)
      expect(await text(browser, 'active-page')).toBe('two')
    })
    expect(await browser.hasElementByCssSelector('#side-render')).toBe(false)
    // It wasn't mistaken for a search param change, which would be retried.
    expect(slotRequests).toHaveLength(1)
  })

  it.each([
    { label: 'without a rewrite', path: 'in-flight', rewritten: 'no' },
    { label: 'with a rewrite', path: 'rewritten-in-flight', rewritten: 'yes' },
  ])(
    'keeps the document when replaceState changes the query during a refresh $label',
    async ({ path, rewritten }) => {
      let page: Playwright.Page
      const browser = await next.browser(
        `/native-history-refresh/${path}?value=1`,
        {
          beforePageLoad(p: Playwright.Page) {
            page = p
          },
        }
      )
      const act = createRouterAct(page!)
      const initialRender = await text(browser, 'page-render')
      expect(await text(browser, 'page-value')).toBe('1')
      await markDocument(browser)

      await browser.elementById('replace-2').click()
      await retry(async () => {
        expect(await text(browser, 'client-value')).toBe('2')
      })

      // Responses are held until the scope exits, so the second replaceState
      // always happens while the refresh is in flight.
      await act(async () => {
        await browser.elementById('refresh').click()
        await browser.elementById('replace-3').click()
      })

      await retry(async () => {
        expect(await text(browser, 'page-value')).toBe('3')
      })
      expect(await text(browser, 'client-value')).toBe('3')
      expect(await text(browser, 'page-render')).not.toBe(initialRender)
      expect(await text(browser, 'page-rewritten')).toBe(rewritten)
      expect(new URL(await browser.url()).search).toBe('?value=3')
      await expectSameDocument(browser)
    }
  )
})
