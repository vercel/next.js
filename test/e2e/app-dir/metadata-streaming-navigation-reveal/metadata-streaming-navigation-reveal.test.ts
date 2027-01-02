import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import type * as Playwright from 'playwright'

// React holds back streamed content for 300ms after any Suspense boundary has
// shown or hidden its fallback. The streamed metadata shows nothing on the page,
// so it must neither start that delay for the content nor wait for it.
//
// These tests freeze the browser's clock. Anything that React holds back then
// stays hidden, however slow the machine is.
describe('metadata-streaming-navigation-reveal', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  async function navigateWithFrozenClock(id: string) {
    let page: Playwright.Page | undefined
    const browser = await next.browser('/', {
      async beforePageLoad(p: Playwright.Page) {
        page = p
        await p.clock.install()
      },
    })
    if (page === undefined) {
      throw new Error('Expected beforePageLoad to provide the page')
    }

    await browser.elementById(id).click()
    await browser.waitForElementByCss('#loading')
    // Freeze the clock after the delay that loading.tsx itself starts.
    await page.clock.pauseAt(
      (await page.evaluate(() => Date.now())) + 60 * 1000
    )
    return browser
  }

  it('shows the content as soon as it arrives after the metadata', async () => {
    const browser = await navigateWithFrozenClock('title-first')

    await browser.waitForElementByCss('#content')
    expect(await browser.eval(() => document.title)).toBe('title-first')
  })

  it('sets the title as soon as it arrives after the content', async () => {
    const browser = await navigateWithFrozenClock('content-first')

    await browser.waitForElementByCss('#content')
    await retry(async () => {
      expect(await browser.eval(() => document.title)).toBe('content-first')
    })
  })
})
