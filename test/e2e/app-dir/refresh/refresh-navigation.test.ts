import { nextTestSetup } from 'e2e-utils'
import type { Page } from 'playwright'

describe('app-dir refresh navigation', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it(
    'should not replace a document navigation when refresh is in flight',
    async () => {
      let page!: Page
      const browser = await next.browser('/refresh-in-flight', {
        beforePageLoad(browserPage) {
          page = browserPage
        },
      })

      const refreshRequest = page.waitForRequest((request) => {
        const url = new URL(request.url())
        return (
          url.pathname === '/refresh-in-flight' &&
          url.searchParams.has('_rsc')
        )
      })

      await browser.elementById('refresh-button').click()
      await refreshRequest

      await page.goto(`${next.url}/refresh-in-flight-target`)

      expect(new URL(page.url()).pathname).toBe('/refresh-in-flight-target')
      expect(await browser.elementById('other').text()).toBe('Other')
    }
  )
})
