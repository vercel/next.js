import { FileRef, nextTestSetup, Playwright } from 'e2e-utils'
import {
  getRedboxDescription,
  getRedboxHeader,
  openRedbox,
  retry,
  waitFor,
  waitForNoRedbox,
  waitForRedbox,
} from 'next-test-utils'
import path from 'path'

const envFile = '.env.development.local'

describe(`app-dir-hmr`, () => {
  const { next, isTurbopack } = nextTestSetup({
    files: new FileRef(path.join(__dirname, 'fixtures', 'default-template')),
    patchFileDelay: 1000,
  })

  it('clears a repaired route build error and still reports console errors', async () => {
    const file = 'app/hmr-route-error/route.js'
    const source = await next.readFile(file)
    try {
      const response = await next.fetch('/hmr-route-error')
      expect(response.status).toBe(200)
      expect(await response.text()).toBe('valid')
      const browser = await next.browser('/')
      await next.patchFile(file, 'export function GET( {')
      expect(
        await browser.eval(async () => (await fetch('/hmr-route-error')).status)
      ).toBe(500)
      await waitForRedbox(browser)
      expect(await getRedboxHeader(browser)).toContain('Build Error')
      await retry(async () => {
        expect(
          (await browser.log()).some(
            ({ source, message }) =>
              source === 'error' && message.includes('route.js')
          )
        ).toBe(true)
      })

      await next.patchFile(file, source)
      await retry(async () => {
        expect(await next.render('/hmr-route-error')).toBe('valid')
      })
      await waitForNoRedbox(browser)
      await browser.eval(() => console.error('ordinary console error'))
      await openRedbox(browser)
      expect(await getRedboxHeader(browser)).toContain('Console Error')
      expect(await getRedboxDescription(browser)).toContain(
        'ordinary console error'
      )
    } finally {
      await next.patchFile(file, source)
    }
  })

  describe('filesystem changes', () => {
    // @force-gate turbopack
    it('reloads the page if the server advanced while the client was disconnected', async () => {
      const componentPath = 'app/hmr-reconnect/page.js'
      const originalComponent = await next.readFile(componentPath)
      let forwardHmrTraffic = true
      let droppedHmrMessages = 0
      let reconnectHmr = () => {}
      const subscriptionHashes: Array<string | undefined> = []

      const getHmrValue = (browser: Playwright<unknown>) =>
        browser.eval(`document.querySelector('#hmr-value')?.textContent`)

      try {
        const browser = await next.browser('/hmr-reconnect', {
          async beforePageLoad(page) {
            await page.routeWebSocket(/\/_next\/hmr/, (clientSocket) => {
              const serverSocket = clientSocket.connectToServer()
              function connectServerSocket() {
                serverSocket.onMessage((message) => {
                  if (forwardHmrTraffic) {
                    clientSocket.send(message)
                  } else {
                    droppedHmrMessages++
                  }
                })
              }
              connectServerSocket()
              clientSocket.onMessage((message) => {
                if (typeof message === 'string') {
                  const parsed = JSON.parse(message)
                  if (parsed.type === 'turbopack-subscribe') {
                    subscriptionHashes.push(parsed.hmrVersion)
                  }
                }
                serverSocket.send(message)
              })
              reconnectHmr = () => serverSocket.close()
            })
          },
        })
        await retry(async () => {
          expect(await getHmrValue(browser)).toBe('Initial')
        })

        await next.patchFile(
          componentPath,
          originalComponent.replace('Initial', 'First edit')
        )
        await retry(async () => {
          expect(await getHmrValue(browser)).toBe('First edit')
        })
        await browser.eval(`window.__hmrTestDocument = true`)

        forwardHmrTraffic = false
        await next.patchFile(
          componentPath,
          originalComponent.replace('Initial', 'Second edit')
        )
        await retry(async () => {
          expect(droppedHmrMessages).toBeGreaterThan(0)
        })
        expect(await getHmrValue(browser)).not.toBe('Second edit')
        expect(await browser.eval(`window.__hmrTestDocument`)).toBe(true)

        forwardHmrTraffic = true
        reconnectHmr()
        await retry(async () => {
          expect(subscriptionHashes.some((hash) => hash !== undefined)).toBe(
            true
          )
        })
        await retry(async () => {
          expect(await getHmrValue(browser)).toBe('Second edit')
        }, 10_000)
        expect(await browser.eval(`window.__hmrTestDocument`)).toBeUndefined()
      } finally {
        await next.patchFile(componentPath, originalComponent)
      }
    })

    // Only Turbopack's dev server sends `built` for the compilations a
    // navigation triggers.
    // @force-gate turbopack
    it('does not repeat the Fast Refresh log on navigation after an edit', async () => {
      const componentPath = 'app/fast-refresh-log/message.js'
      const browser = await next.browser('/fast-refresh-log')
      await browser.eval('window.__TEST_NO_RELOAD = true')

      const countLogs = async (message: string) =>
        (await browser.log()).filter((log) => log.message.includes(message))
          .length
      const countBuiltMessages = async () =>
        (await browser.websocketFrames()).filter(
          ({ payload }) =>
            typeof payload === 'string' && payload.includes('"type":"built"')
        ).length
      const navigateAwayAndBack = async () => {
        await browser
          .elementByCss('#to-other')
          .click()
          .waitForElementByCss('#other')
        await browser
          .elementByCss('#to-home')
          .click()
          .waitForElementByCss('#message')
      }

      // Compile both routes before the edit.
      await navigateAwayAndBack()

      await next.patchFile(
        componentPath,
        (content) => content.replace('Initial', 'Edited'),
        async () => {
          await retry(async () => {
            expect(await browser.elementByCss('#message').text()).toBe('Edited')
          })

          const builtMessagesBeforeNavigation = await countBuiltMessages()
          for (let i = 0; i < 3; i++) {
            await navigateAwayAndBack()
          }
          // Navigating triggers compilations that finish too quickly for the
          // dev server to send `building`, so the client only gets `built`.
          await retry(async () => {
            expect(await countBuiltMessages()).toBeGreaterThan(
              builtMessagesBeforeNavigation
            )
          })
          // Round-trip to the page so console messages logged while handling
          // those `built` messages have been delivered.
          await browser.eval('1')

          // Every `done` log belongs to a `rebuilding` log. A `done` log on
          // its own replays an update that was already reported.
          expect(await countLogs('[Fast Refresh] done in')).toBe(
            await countLogs('[Fast Refresh] rebuilding')
          )
        }
      )

      expect(await browser.eval('window.__TEST_NO_RELOAD')).toBe(true)
    })

    it('should not continously poll when hitting a not found page', async () => {
      let requestCount = 0

      const browser = await next.browser('/does-not-exist', {
        beforePageLoad(page) {
          page.on('request', (request) => {
            const url = new URL(request.url())
            if (url.pathname === '/does-not-exist') {
              requestCount++
            }
          })
        },
      })
      const body = await browser.elementByCss('body').text()
      expect(body).toContain('404')

      await waitFor(3000)

      expect(requestCount).toBe(1)
    })

    it('should not break when renaming a folder', async () => {
      const browser = await next.browser('/folder')
      const text = await browser.elementByCss('h1').text()
      expect(text).toBe('Hello')

      // Rename folder
      await next.renameFolder('app/folder', 'app/folder-renamed')

      try {
        // Should be 404 in a few seconds
        await retry(async () => {
          const body = await browser.elementByCss('body').text()
          expect(body).toContain('404')
        })

        // The new page should be rendered
        const newHTML = await next.render('/folder-renamed')
        expect(newHTML).toContain('Hello')

        expect(next.cliOutput).not.toContain('FATAL')
      } finally {
        // Rename it back
        await next.renameFolder('app/folder-renamed', 'app/folder')
      }
    })

    it('should update server components after navigating to a page with a different runtime', async () => {
      const browser = await next.browser('/env/node')
      expect(await browser.elementByCss('p').text()).toBe('mac')

      await browser.loadPage(`${next.url}/env/edge`)
      await browser.eval('window.__TEST_NO_RELOAD = true')
      expect(await browser.elementByCss('p').text()).toBe('mac')

      const getCliOutput = next.getCliOutputFromHere()
      await next.patchFile(envFile, 'MY_DEVICE="ipad"', async () => {
        await waitFor(() => getCliOutput().includes('Reload env'))

        // use an extra-long timeout since the environment reload can be a
        // little slow (especially on overloaded CI servers)
        await retry(async () => {
          expect(await browser.elementByCss('p').text()).toBe('ipad')
        }, 5000 /* ms */)

        expect(await browser.eval('window.__TEST_NO_RELOAD === true')).toBe(
          true
        )
      })

      // ensure it's restored back to "mac" before the next test
      await retry(async () => {
        expect(await browser.elementByCss('p').text()).toBe('mac')
      })

      expect(next.cliOutput).not.toContain('FATAL')
    })

    it('should have no unexpected action error for hmr', async () => {
      expect(next.cliOutput).not.toContain('Unexpected action')
    })

    it('can navigate cleanly to a page that requires a change in the Webpack runtime', async () => {
      // This isn't a very accurate test since the Webpack runtime is somewhat an implementation detail.
      // To ensure this is still valid, check the `*/webpack.*.hot-update.js` network response content when the navigation is triggered.
      // If there is new functionality added, the test is still valid.
      // If not, the test doesn't cover anything new.
      // TODO: Enforce console.error assertions or MPA navigation assertions in all tests instead.
      const browser = await next.browser('/bundler-runtime-changes')
      await browser.eval('window.__TEST_NO_RELOAD = true')

      await browser
        .elementByCss('a')
        .click()
        .waitForElementByCss('[data-testid="new-runtime-functionality-page"]', {
          state: 'attached',
        })

      const logs = await browser.log()
      // TODO: Should assert on all logs but these are cluttered with logs from our test utils (e.g. playwright tracing or webdriver)
      // Turbopack sends no client update for this navigation, and only logs a no-op rebuild when
      // compiling the page takes longer than its suppression delay.
      if (!isTurbopack) {
        expect(logs).toEqual(
          expect.arrayContaining([
            {
              message: expect.stringContaining('[Fast Refresh] done in'),
              source: 'log',
            },
          ])
        )
      }
      expect(logs).not.toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            source: 'error',
          }),
        ])
      )
      // No MPA navigation triggered
      expect(await browser.eval('window.__TEST_NO_RELOAD')).toEqual(true)

      expect(next.cliOutput).not.toContain('FATAL')
    })
  })
})
