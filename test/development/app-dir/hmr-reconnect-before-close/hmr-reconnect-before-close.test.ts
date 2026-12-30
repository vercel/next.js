import type { WebSocketRoute } from 'playwright'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe('hmr-reconnect-before-close', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('keeps updating a page that reconnected before the server handled its old socket closing', async () => {
    const sockets: {
      id: string | null
      page: WebSocketRoute
      server: WebSocketRoute
      // The server sent a message on the socket, so it registered it.
      connected: boolean
      serverClosed: boolean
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
            serverClosed: false,
          }
          serverSide.onMessage((message) => {
            socket.connected = true
            pageSide.send(message)
          })
          // Closing one side doesn't close the other.
          serverSide.onClose(() => {
            socket.serverClosed = true
          })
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

    await sockets[0].server.close()
    await retry(async () => {
      expect(sockets[0].serverClosed).toBe(true)
    })
    // Round-trip the server event loop after the close handshake so the
    // server's socket close listener has run before the edit.
    expect((await next.fetch('/')).status).toBe(200)

    await next.patchFile('app/value.ts', `export const value = 'two'\n`)
    await retry(async () => {
      expect(await browser.elementByCss('#value').text()).toBe('two')
    })
    expect(documents).toBe(1)
  })
})
