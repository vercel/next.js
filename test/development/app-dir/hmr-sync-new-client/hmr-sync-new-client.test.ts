import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import { chromium, firefox, webkit } from 'playwright'

describe('hmr-sync-new-client', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('does not reload an open page when another client connects after a new route compiled', async () => {
    const syncMessagesOnA: string[] = []
    const browserA = await next.browser('/a', {
      beforePageLoad(page) {
        page.on('websocket', (ws) => {
          ws.on('framereceived', ({ payload }) => {
            if (typeof payload !== 'string' || !payload.startsWith('{')) return
            const message = JSON.parse(payload)
            if (message.type === 'sync') {
              syncMessagesOnA.push(message.hash)
            }
          })
        })
      },
    })

    // Wait for the page to be hydrated and connected to the HMR server.
    await retry(async () => {
      expect(syncMessagesOnA).toHaveLength(1)
    })
    await browserA.elementByCss('#increment').click()
    await retry(async () => {
      expect(await browserA.elementByCss('#increment').text()).toBe('Count: 1')
    })
    // Survives client-side state updates, but not a reload.
    await browserA.eval('window.__NOT_RELOADED = true')

    // Compile a new route without opening it in a browser yet. This advances
    // the compilation hash past the one page A got in its `sync` message.
    expect((await next.fetch('/b')).status).toBe(200)

    // Connect a second client from another browser. `next.browser` would close
    // page A, so launch this one directly.
    const browserName = (process.env.BROWSER_NAME || 'chrome').toLowerCase()
    const browserType =
      browserName === 'safari'
        ? webkit
        : browserName === 'firefox'
          ? firefox
          : chromium
    const otherBrowser = await browserType.launch({
      headless: !!process.env.HEADLESS,
    })
    try {
      const pageB = await otherBrowser.newPage()
      let syncMessagesOnB = 0
      pageB.on('websocket', (ws) => {
        ws.on('framereceived', ({ payload }) => {
          if (typeof payload === 'string' && payload.includes('"sync"')) {
            syncMessagesOnB++
          }
        })
      })
      await pageB.goto(`${next.url}/b`)
      expect(await pageB.locator('#page-b').textContent()).toBe('Page B')
      // The `sync` for the new client is sent in the same turn as it would be
      // sent to page A, so once B has it, A would have it too.
      await retry(async () => {
        expect(syncMessagesOnB).toBe(1)
      })
    } finally {
      await otherBrowser.close()
    }

    expect(syncMessagesOnA).toHaveLength(1)
    expect(await browserA.eval('window.__NOT_RELOADED')).toBe(true)
    expect(await browserA.elementByCss('#increment').text()).toBe('Count: 1')
  })
})
