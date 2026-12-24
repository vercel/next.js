import { nextTestSetup } from 'e2e-utils'
import { createRouterAct } from 'router-act'
import type { Page } from 'playwright'

describe('navigation interrupted by a server action', () => {
  const { next } = nextTestSetup({ files: __dirname })

  it('does not report a conditional use() when the action provides the pending segment', async () => {
    let act: ReturnType<typeof createRouterAct>
    const browser = await next.browser('/', {
      beforePageLoad(page: Page) {
        act = createRouterAct(page)
      },
    })

    // Visit enough items that the first one is no longer kept mounted. The
    // router still knows its route, so going back renders it immediately and
    // suspends on the response.
    for (const id of [1, 2, 3, 4, 5]) {
      await act(
        async () => {
          await browser.elementById(`to-${id}`).click()
        },
        { includes: `Item number ${id}` }
      )
      await browser.waitForElementByCss(`#item-${id}`)
    }

    await act(async () => {
      // Go back to the first item, and hold its response until the outer scope
      // exits.
      await act(
        async () => {
          await browser.elementById('to-1').click()
        },
        { includes: 'Item number 1', block: true }
      )

      // The response to the action contains the page that is still pending.
      await act(
        async () => {
          await browser.elementById('action').click()
        },
        { includes: 'Item number 1' }
      )
      await browser.waitForElementByCss('#item-1')
    })

    const logs = await browser.log()
    expect(logs.filter((log) => log.source === 'error')).toEqual([])
  })
})
