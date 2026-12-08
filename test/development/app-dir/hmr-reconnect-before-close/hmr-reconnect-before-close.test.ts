import type { WebSocketRoute } from 'playwright'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe('hmr-reconnect-before-close', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: { NEXT_TEST_LOG_HMR: '1' },
  })

  it('keeps updating a page that reconnected before the server handled its old socket closing', async () => {
    const sockets: {
      id: string | null
      page: WebSocketRoute
      server: WebSocketRoute
      // The server sent a message on the socket, so it registered it.
      connected: boolean
    }[] = []
    let documents = 0
    const browser = await next.browser('/', {
      async beforePageLoad(page) {
        page.on('request', (request) => {
          if (
            request.isNavigationRequest() &&
            request.frame() === page.mainFrame()
          ) {
            documents++
          }
        })
        await page.routeWebSocket(/\/_next\/hmr/, (pageSide) => {
          const serverSide = pageSide.connectToServer()
          const socket = {
            id: new URL(pageSide.url()).searchParams.get('id'),
            page: pageSide,
            server: serverSide,
            connected: false,
          }
          serverSide.onMessage((message) => {
            socket.connected = true
            pageSide.send(message)
          })
          // Closing one side doesn't close the other.
          serverSide.onClose(() => {})
          pageSide.onClose(() => {})
          sockets.push(socket)
        })
      },
    })
    expect(await browser.elementByCss('#value').text()).toBe('one')
    await retry(async () => {
      expect(sockets.length).toBe(1)
      expect(sockets[0].connected).toBe(true)
    })

    // The page's socket closes, and the page reconnects before the server
    // handles the old one closing.
    await sockets[0].page.close()
    await retry(async () => {
      expect(sockets.length).toBe(2)
      expect(sockets[1].connected).toBe(true)
    })
    expect(sockets[0].id).toBeTruthy()
    expect(sockets[1].id).toBe(sockets[0].id)

    const outputBefore = next.cliOutput.length
    await sockets[0].server.close()
    await retry(async () => {
      expect(next.cliOutput.slice(outputBefore)).toContain(
        '[hmr-test] socket-closed'
      )
    })

    await next.patchFile('app/value.ts', `export const value = 'two'\n`)
    await retry(async () => {
      expect(await browser.elementByCss('#value').text()).toBe('two')
    })
    expect(documents).toBe(1)
  })
})
