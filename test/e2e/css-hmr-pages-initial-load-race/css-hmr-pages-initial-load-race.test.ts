import { nextTestSetup } from 'e2e-utils'
import { assertCssHmrStartupRecovery } from '../../lib/css-hmr-initial-load-race'
import { gate, retry } from 'next-test-utils'

// No App directory or prewarmed route: the first browser loads Pages' global CSS
// through _app. An App route observer must not mask this independent regression.
describe('css-hmr-pages-initial-load-race', () => {
  const { next } = nextTestSetup({ files: __dirname })

  // Requires a local file edit and a development HMR stream.
  // @force-gate dev && turbopack
  it('reloads a missed global CSS edit on the very first Pages navigation', async () => {
    await assertCssHmrStartupRecovery(next, '/', 'global.css')
  })

  // @force-gate dev && turbopack
  it('recovers when the first greeting is delivered only after hydration', async () => {
    await assertCssHmrStartupRecovery(next, '/', 'global.css', {
      delayGreetingUntilHydrated: true,
    })
  })

  it('only emits the Pages baseline for actual dev Turbopack HMR', async () => {
    const hasHmr = await gate('dev && turbopack')
    const response = await next.fetch('/')
    expect(response.status).toBe(200)
    const html = await response.text()
    if (hasHmr) expect(html).toMatch(/var __nextHmrInitialVersion="\d+";/)
    else expect(html).not.toContain('__nextHmrInitialVersion')
  })

  // @force-gate dev && turbopack
  it('keeps an unchanged Pages load at one document and one CSS request', async () => {
    let documents = 0
    let stylesheets = 0
    let greeting: string | undefined
    let firstSubscription: string | undefined
    const browser = await next.browser('/', {
      async beforePageLoad(page) {
        page.on('request', (request) => {
          if (
            request.isNavigationRequest() &&
            request.frame() === page.mainFrame()
          ) {
            documents++
          }
          if (new URL(request.url()).pathname.endsWith('.css')) stylesheets++
        })
        await page.routeWebSocket(/\/_next\/hmr/, (clientSocket) => {
          const serverSocket = clientSocket.connectToServer()
          serverSocket.onMessage((payload) => {
            if (typeof payload === 'string') {
              const message = JSON.parse(payload)
              if (message.type === 'turbopack-connected') {
                greeting ??= message.data.hmrVersion
              }
            }
            clientSocket.send(payload)
          })
          clientSocket.onMessage((payload) => {
            if (typeof payload === 'string') {
              const message = JSON.parse(payload)
              if (message.type === 'turbopack-subscribe') {
                firstSubscription ??= message.hmrVersion
              }
            }
            serverSocket.send(payload)
          })
        })
      },
    })
    await retry(async () => {
      expect(greeting).toMatch(/^\d+$/)
      expect(firstSubscription).toMatch(/^\d+$/)
    })
    expect(greeting).toBe(await browser.eval('window.__nextHmrInitialVersion'))
    expect(firstSubscription).toBe(greeting)
    await browser.elementByCss('#counter').click()
    expect(await browser.elementByCss('#counter').text()).toBe('1')
    expect(documents).toBe(1)
    expect(stylesheets).toBe(1)
  })
})
