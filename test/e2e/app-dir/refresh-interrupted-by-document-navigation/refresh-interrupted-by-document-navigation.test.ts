import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import type { Request } from 'playwright'

describe('refresh interrupted by a document navigation', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname,
  })
  if (isNextDev) {
    // In dev, compiling the target page pushes an HMR update to the current
    // page, and Safari cancelling that update triggers a full reload, which
    // is unrelated to the router behavior tested here.
    it('is skipped in development', () => {})
    return
  }

  async function startRefresh() {
    let refreshRequested: () => void
    const refreshRequest = new Promise<void>((resolve) => {
      refreshRequested = resolve
    })
    const browser = await next.browser('/item', {
      beforePageLoad(page) {
        page.on('request', (request: Request) => {
          const url = new URL(request.url())
          if (url.pathname === '/item' && url.searchParams.has('_rsc')) {
            refreshRequested()
          }
        })
      },
    })
    const renderedAt = await browser.elementById('rendered-at').text()
    await browser.elementById('refresh').click()
    await refreshRequest
    return { browser, renderedAt }
  }

  // https://github.com/vercel/next.js/issues/103025
  it('should not override a navigation to a URL entered in the address bar', async () => {
    const { browser } = await startRefresh()
    await browser.get(next.url + '/other')

    await browser.waitForElementByCss('#other')
    // Leave time for a fallback navigation to land, if there is one.
    await new Promise((resolve) => setTimeout(resolve, 3000))
    expect(new URL(await browser.url()).pathname).toBe('/other')
    expect(await browser.hasElementByCss('#other')).toBe(true)
  })

  it('should not override a navigation started with location.assign', async () => {
    const { browser } = await startRefresh()
    await browser.eval(`location.assign('/other')`)

    await browser.waitForElementByCss('#other')
    await new Promise((resolve) => setTimeout(resolve, 3000))
    expect(new URL(await browser.url()).pathname).toBe('/other')
    expect(await browser.hasElementByCss('#other')).toBe(true)
  })

  it('should finish the refresh if the navigation does not unload the page', async () => {
    const { browser, renderedAt } = await startRefresh()
    await browser.eval(`location.assign('/no-content')`)

    await retry(async () => {
      expect(await browser.elementById('rendered-at').text()).not.toBe(
        renderedAt
      )
    })
    expect(new URL(await browser.url()).pathname).toBe('/item')
  })
})
