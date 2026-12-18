import type { Page } from 'playwright'
import { nextTestSetup } from 'e2e-utils'
import { retry, waitForNoRedbox } from 'next-test-utils'

function listenForHmrConnection(page: Page, onConnected: () => void) {
  page.on('websocket', (webSocket) => {
    if (!webSocket.url().includes('/_next/hmr')) return

    webSocket.on('framereceived', ({ payload }) => {
      if (typeof payload !== 'string' || !payload.startsWith('{')) return

      const message = JSON.parse(payload)
      if (
        message.type === 'sync' ||
        message.type === 'turbopack-connected'
      ) {
        onConnected()
      }
    })
  })
}

describe('hmr-iframe', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('should not reload an open tab when a route is compiled on demand', async () => {
    let firstTabConnected = false
    const firstTab = await next.browser('/page2', {
      beforePageLoad(page) {
        listenForHmrConnection(page, () => {
          firstTabConnected = true
        })
      },
    })
    await retry(async () => {
      expect(firstTabConnected).toBe(true)
    })
    await firstTab.eval('window.marker = 1')

    let secondTabConnected = false
    const secondTab = await next.browser('/page1', {
      beforePageLoad(page) {
        listenForHmrConnection(page, () => {
          secondTabConnected = true
        })
      },
    })
    expect(
      await (await (await secondTab.elementByCss('iframe')).contentFrame())
        .locator('p')
        .innerText()
    ).toBe('content')

    await retry(async () => {
      expect(secondTabConnected).toBe(true)
    })
    expect(await firstTab.eval('window.marker')).toBe(1)
  })

  it('should do HMR when rendering two server component changes at the same time', async () => {
    let browser = await next.browser('/page1')

    expect(
      await (
        await (await browser.elementByCss('iframe')).contentFrame()
      )
        .locator('p')
        .innerText()
    ).toEqual('content')

    let cliOutputLength = next.cliOutput.length

    await next.patchFile('app/page2/page.tsx', (content) =>
      content.replace('content', 'content-new')
    )

    await waitForNoRedbox(browser)
    expect(
      await (
        await (await browser.elementByCss('iframe')).contentFrame()
      )
        .locator('p')
        .innerText()
    ).toEqual('content-new')

    const cliOutput = next.cliOutput.slice(cliOutputLength)
    expect(cliOutput).not.toContain('Error')
    expect(cliOutput).not.toContain('Could not find the module')

    await next.stop()
    await next.clean()
  })
})
