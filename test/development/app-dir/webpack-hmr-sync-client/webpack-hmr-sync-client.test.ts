import { nextTestSetup } from 'e2e-utils'
import { retry, waitFor } from 'next-test-utils'
import type { Page } from 'playwright'

describe('webpack-hmr-sync-client', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  async function expectStatePreservedWhenOpeningTab(path: string) {
    let firstPage: Page
    let documents = 0
    const browser = await next.browser('/', {
      beforePageLoad(page) {
        firstPage = page
        page.on('request', (request) => {
          if (
            request.isNavigationRequest() &&
            request.frame() === page.mainFrame()
          ) {
            documents++
          }
        })
      },
    })

    let otherPage: Page | undefined
    try {
      await browser.elementById('counter').click()
      await retry(async () => {
        expect(await browser.elementById('counter').text()).toBe('Count: 1')
        const frames = await browser.websocketFrames()
        expect(
          frames.some(({ payload }) =>
            /"type":"(?:sync|turbopack-connected)"/.test(String(payload))
          )
        ).toBe(true)
      })
      const timeOrigin = await browser.eval('performance.timeOrigin')

      // next.browser() closes existing pages, so create the second tab from
      // the current context to keep both HMR clients connected.
      otherPage = await firstPage!.context().newPage()
      const connected = otherPage.waitForEvent('console', {
        predicate: (message) => message.text().includes('[HMR] connected'),
      })
      expect((await otherPage.goto(next.url + path))?.status()).toBe(200)
      await connected
      await otherPage.waitForLoadState('load')

      // Observe for an unwanted reload after the second HMR client connects.
      await waitFor(1000)
      expect(documents).toBe(1)
      expect(await browser.elementById('counter').text()).toBe('Count: 1')
      expect(await browser.eval('performance.timeOrigin')).toBe(timeOrigin)
    } finally {
      await otherPage?.close()
      await browser.close()
    }
  }

  it('preserves state when a newly compiled route opens in another tab', async () => {
    await expectStatePreservedWhenOpeningTab('/other')
  })

  it('preserves state when an already compiled route opens in another tab', async () => {
    await expectStatePreservedWhenOpeningTab('/')
  })
})
