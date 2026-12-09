import os from 'os'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

const HMR_DIAGNOSTIC = 'Could not connect to the Next.js dev server'

// The dev server listens on all interfaces in tests, so it can also be opened
// through a non-loopback address of this machine. Browsers send that address
// as the page's origin, which is neither loopback nor allowlisted.
function getNonLoopbackAddress(): string {
  for (const addresses of Object.values(os.networkInterfaces())) {
    for (const address of addresses ?? []) {
      if (address.family === 'IPv4' && !address.internal) {
        return address.address
      }
    }
  }
  throw new Error('Expected a non-loopback IPv4 address for this machine')
}

describe('app-dir-allowed-dev-origins', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('hydrates and connects HMR when opened at 127.0.0.1', async () => {
    const browser = await next.browser('/', {
      baseUrl: `http://127.0.0.1:${next.appPort}`,
    })

    await retry(async () => {
      const logs = await browser.log()
      expect(logs).toContainEqual({
        source: 'log',
        message: '[HMR] connected',
      })
    })

    await browser.elementByCss('#increment').click()
    await retry(async () => {
      expect(await browser.elementByCss('#increment').text()).toBe('Count: 1')
    })
    expect(next.cliOutput).not.toContain('from "127.0.0.1"')
  })

  it('does not log the blocked-origin diagnostic after HMR has connected', async () => {
    let closeHmrConnection = () => {}

    const browser = await next.browser('/', {
      baseUrl: `http://127.0.0.1:${next.appPort}`,
      async beforePageLoad(page) {
        await page.routeWebSocket(/\/_next\/hmr/, (clientSocket) => {
          const serverSocket = clientSocket.connectToServer()
          clientSocket.onMessage((message) => serverSocket.send(message))
          serverSocket.onMessage((message) => clientSocket.send(message))
          closeHmrConnection = () => serverSocket.close()
        })
      },
    })

    await retry(async () => {
      const logs = await browser.log()
      expect(logs).toContainEqual({
        source: 'log',
        message: '[HMR] connected',
      })
    })

    const connectedLogCount = (await browser.log()).filter(
      (log) => log.source === 'log' && log.message === '[HMR] connected'
    ).length
    closeHmrConnection()

    await retry(async () => {
      const logs = await browser.log()
      expect(
        logs.filter(
          (log) => log.source === 'log' && log.message === '[HMR] connected'
        ).length
      ).toBeGreaterThan(connectedLogCount)
    })

    const logs = await browser.log()
    expect(logs.some((log) => log.message.includes(HMR_DIAGNOSTIC))).toBe(false)
  })

  it('logs one diagnostic when HMR is blocked for a non-loopback host', async () => {
    const host = getNonLoopbackAddress()
    const browser = await next.browser('/', {
      baseUrl: `http://${host}:${next.appPort}`,
    })

    await retry(async () => {
      const logs = await browser.log()
      const websocketErrors = logs.filter(
        (log) =>
          log.source === 'error' &&
          log.message.includes('WebSocket connection to')
      )
      expect(websocketErrors.length).toBeGreaterThan(1)
    })

    const diagnostics = (await browser.log()).filter(
      (log) => log.source === 'error' && log.message.includes(HMR_DIAGNOSTIC)
    )
    expect(diagnostics).toHaveLength(1)
    expect(diagnostics[0].message).toContain(`"${host}"`)
    expect(diagnostics[0].message).toContain('allowedDevOrigins')
    expect(next.cliOutput).toContain(`from "${host}"`)
  })

  it('does not blame allowedDevOrigins when HMR fails for another reason', async () => {
    // The page's host is allowed, but the socket never opens, as with a proxy
    // that doesn't forward WebSocket upgrades.
    const browser = await next.browser('/', {
      baseUrl: `http://127.0.0.1:${next.appPort}`,
      async beforePageLoad(page) {
        await page.routeWebSocket(/\/_next\/hmr/, (clientSocket) => {
          clientSocket.close()
        })
      },
    })

    await retry(async () => {
      const logs = await browser.log()
      expect(
        logs.filter(
          (log) =>
            log.source === 'warning' && log.message.includes(HMR_DIAGNOSTIC)
        )
      ).toHaveLength(1)
    })

    const logs = await browser.log()
    expect(
      logs.some(
        (log) => log.source === 'error' && log.message.includes(HMR_DIAGNOSTIC)
      )
    ).toBe(false)
    expect(
      logs.some(
        (log) =>
          log.message.includes(HMR_DIAGNOSTIC) &&
          log.message.includes('allowedDevOrigins')
      )
    ).toBe(false)
  })
})
