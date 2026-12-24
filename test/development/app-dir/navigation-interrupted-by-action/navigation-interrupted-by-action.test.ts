import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import type { Page } from 'playwright'

describe('navigation interrupted by a server action', () => {
  const { next } = nextTestSetup({ files: __dirname })

  it('does not report a conditional use() when the action provides the pending segment', async () => {
    let page: Page
    const browser = await next.browser('/', {
      beforePageLoad(p: Page) {
        page = p
      },
    })

    // Visit enough items that the first one is no longer kept mounted. The
    // router still knows its route, so going back renders it immediately and
    // suspends on the response.
    for (const id of [1, 2, 3, 4, 5]) {
      await browser.elementById(`to-${id}`).click()
      await browser.waitForElementByCss(`#item-${id}`)
    }

    let releaseNavigation: () => void
    const navigationReleased = new Promise<void>((resolve) => {
      releaseNavigation = resolve
    })
    let isNavigationPending = false
    await page.route(
      (url) => url.pathname === '/item/1',
      async (route) => {
        if (route.request().method() === 'GET') {
          isNavigationPending = true
          await navigationReleased
        }
        await route.continue()
      }
    )

    await browser.elementById('to-1').click()
    await retry(() => {
      expect(isNavigationPending).toBe(true)
    })

    // The response to the action contains the page that is still pending.
    await browser.elementById('action').click()
    await browser.waitForElementByCss('#item-1')
    releaseNavigation()

    const logs = await browser.log()
    expect(logs.filter((log) => log.source === 'error')).toEqual([])
  })
})
