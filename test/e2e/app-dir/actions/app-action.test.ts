import { setupAppActionTest } from '../app-action-test-setup'
import {
  waitForRedbox,
  retry,
  getRedboxSource,
  listClientChunks,
} from 'next-test-utils'
import fs from 'node:fs/promises'
import { join } from 'node:path'

const GENERIC_RSC_ERROR =
  'Error: Minified React error #441; visit https://react.dev/errors/441 for the full message or use the non-minified dev environment for full errors and additional helpful warnings.'

// increment to trigger deploy tests: v1
describe('app-dir action handling', () => {
  const { next, isNextDev, isNextStart, isNextDeploy, isTurbopack } =
    setupAppActionTest()

  if (isNextStart) {
    it('should output exportName and filename info in manifest', async () => {
      const referenceManifest = await next.readJSON(
        `${next.distDir}/server/server-reference-manifest.json`
      )
      let foundExportNames = []

      for (const item in referenceManifest.node) {
        try {
          const itemInfo = referenceManifest.node[item]

          foundExportNames.push(itemInfo.exportedName)

          expect(itemInfo.filename).toBeString()
          // can be outside app dir but this test suite has them all in app
          expect(itemInfo.filename).toStartWith('app/')
          expect(itemInfo.exportedName).toBeString()
        } catch (err) {
          require('console').error(`Invalid action entry ${item}`, err)
          throw err
        }
      }
      for (const item in referenceManifest.edge) {
        try {
          const itemInfo = referenceManifest.edge[item]

          foundExportNames.push(itemInfo.exportedName)

          expect(itemInfo.filename).toBeString()
          expect(itemInfo.exportedName).toBeString()
        } catch (err) {
          require('console').error(`Invalid action entry ${item}`, err)
          throw err
        }
      }

      expect(foundExportNames).toContain('setCookie')
      expect(foundExportNames).toContain('getCookie')
      expect(foundExportNames).toContain('getHeader')
      expect(foundExportNames).toContain('setCookieWithMaxAge')
    })
  }

  it('should handle action correctly with middleware rewrite', async () => {
    const browser = await next.browser('/rewrite-to-static-first')
    let actionRequestStatus: number | undefined

    browser.on('response', async (res) => {
      if (
        res.url().includes('rewrite-to-static-first') &&
        res.request().method() === 'POST'
      ) {
        actionRequestStatus = res.status()
      }
    })
    await browser.elementByCss('#inc').click()

    await retry(async () => {
      expect(Number(await browser.elementByCss('#count').text())).toBe(1)
    })

    expect(actionRequestStatus).toBe(200)
  })

  it('should handle basic actions correctly', async () => {
    const browser = await next.browser('/server')

    const cnt = await browser.elementById('count').text()
    expect(cnt).toBe('0')

    await browser.elementByCss('#inc').click()
    await retry(async () => {
      expect(await browser.elementById('count').text()).toBe('1')
    })

    await browser.elementByCss('#inc').click()
    await retry(async () => {
      expect(await browser.elementById('count').text()).toBe('2')
    })
    await browser.elementByCss('#double').click()
    await retry(async () => {
      expect(await browser.elementById('count').text()).toBe('4')
    })

    await browser.elementByCss('#dec').click()
    await retry(async () => {
      expect(await browser.elementById('count').text()).toBe('3')
    })
  })

  it('should report errors with bad inputs correctly', async () => {
    const browser = await next.browser('/error-handling', {
      pushErrorAsConsoleLog: true,
    })

    await browser.elementByCss('#submit').click()

    await retry(async () => {
      const logs = await browser.log()

      expect(logs).toMatchObject(
        expect.arrayContaining([
          expect.objectContaining({
            message: expect.stringContaining(
              isNextDev
                ? 'Cannot access value on the server.'
                : GENERIC_RSC_ERROR.replace(/^Error: /, '')
            ),
          }),
        ])
      )
    })
  })

  it('should propagate errors from a `text/plain` response to an error boundary', async () => {
    const customErrorText = 'Custom error!'
    const browser = await next.browser('/error-handling', {
      beforePageLoad(page) {
        page.route('**/error-handling', async (route) => {
          const requestHeaders = await route.request().allHeaders()
          if (requestHeaders['next-action']) {
            await route.fulfill({
              status: 500,
              contentType: 'text/plain',
              body: customErrorText,
            })
          } else {
            await route.continue()
          }
        })
      },
    })

    await browser.elementById('submit-transition').click()
    const error = await browser.waitForElementByCss('#error-text')
    expect(await error.text()).toBe(customErrorText)
  })

  it('should trigger an error boundary for action responses with an invalid content-type', async () => {
    const customErrorText = 'Custom error!'
    const browser = await next.browser('/error-handling', {
      beforePageLoad(page) {
        page.route('**/error-handling', async (route) => {
          const requestHeaders = await route.request().allHeaders()
          if (requestHeaders['next-action']) {
            await route.fulfill({
              status: 500,
              contentType: 'application/json',
              body: JSON.stringify({ error: customErrorText }),
            })
          } else {
            await route.continue()
          }
        })
      },
    })

    await browser.elementById('submit-transition').click()
    const error = await browser.waitForElementByCss('#error-text')
    expect(await error.text()).toBe(
      'An unexpected response was received from the server.'
    )
  })

  it('should error if server action arguments list is too long', async () => {
    const browser = await next.browser('/too-many-args')
    const cliOutputIndex = next.cliOutput.length
    await browser.elementById('submit').click()
    const expectedError =
      'Error: Server Action arguments list is too long (1001). Maximum allowed is 1000.'

    const error = await browser.waitForElementByCss('#error-text')
    if (isNextDev) {
      expect(await error.text()).toBe(expectedError)
    } else {
      expect(await error.text()).toBe(GENERIC_RSC_ERROR)
    }

    if (!isNextDeploy) {
      const cliOutput = next.cliOutput.slice(cliOutputIndex)
      expect(cliOutput).toInclude(expectedError)
      expect(cliOutput).not.toInclude('Action was called')
    }
  })

  it('should support headers and cookies', async () => {
    const browser = await next.browser('/header')

    await browser.elementByCss('#cookie').click()
    await retry(async () => {
      const res = await browser.elementByCss('h1', { state: 'attached' }).text()
      const id = res.split(':', 2)
      expect(id[0]).toBeDefined()
      expect(id[0]).toBe(id[1])
    })

    await browser.elementByCss('#header').click()
    await retry(async () => {
      const res = await browser.elementByCss('h1').text()
      expect(res).toContain('Mozilla')
    })

    // Set cookies
    await browser.elementByCss('#setCookie').click()
    await retry(async () => {
      const res = await browser.elementByCss('h1').text()
      const id = res.split(':', 3)

      expect(id[0]).toBeDefined()
      expect(id[0]).toBe(id[1])
      expect(id[0]).toBe(id[2])
    })
  })

  it.each([
    { description: 'with javascript', disableJavaScript: false },
    { description: 'no javascript', disableJavaScript: true },
  ])(
    'should support setting cookies when redirecting ($description)',
    async ({ disableJavaScript }) => {
      const browser = await next.browser('/mutate-cookie-with-redirect', {
        disableJavaScript,
      })
      expect(await browser.elementByCss('#value').text()).toBe('<null>')

      await browser.elementByCss('#update-cookie').click()
      await browser.elementByCss('#redirect-target')

      expect(await browser.elementByCss('#value').text()).toMatch(/\d+/)
      expect(await browser.eval('document.cookie')).toMatch(
        /(?:^|(?:; ))testCookie=\d+/
      )
    }
  )

  it('should support headers in client imported actions', async () => {
    const logs: string[] = []
    next.on('stdout', (log) => {
      logs.push(log)
    })
    next.on('stderr', (log) => {
      logs.push(log)
    })

    const currentTimestamp = Date.now()

    const browser = await next.browser('/client')
    await browser.elementByCss('#get-header').click()

    // we don't have access to runtime logs on deploy
    if (!isNextDeploy) {
      await retry(() => {
        expect(
          logs.some((log) => log.includes('accept header: text/x-component'))
        ).toBe(true)
      })
    }

    await retry(async () => {
      const cookie = await browser.eval('document.cookie')
      expect(cookie).toContain('test-cookie')
    })

    expect(
      await browser.eval('+document.cookie.match(/test-cookie=(\\d+)/)[1]')
    ).toBeGreaterThanOrEqual(currentTimestamp)
  })

  it('should not log errors for non-action form POSTs', async () => {
    const logs: string[] = []
    next.on('stdout', (log) => {
      logs.push(log)
    })
    next.on('stderr', (log) => {
      logs.push(log)
    })

    const browser = await next.browser('/non-action-form')
    await browser.elementByCss('button').click()

    await retry(async () => {
      expect(await browser.url()).toBe(`${next.url}/`)
    })

    // we don't have access to runtime logs on deploy
    if (!isNextDeploy) {
      await retry(() => {
        expect(
          logs.some((log) =>
            log.includes('Failed to find Server Action "null"')
          )
        ).toBe(false)
      })
    }
  })

  it('should support setting cookies in route handlers with the correct overrides', async () => {
    const res = await next.fetch('/handler')
    const setCookieHeader = res.headers.get('set-cookie')
    expect(setCookieHeader).toContain('bar=bar2; Path=/')
    expect(setCookieHeader).toContain('baz=baz2; Path=/')
    expect(setCookieHeader).toContain('foo=foo1; Path=/')
    expect(setCookieHeader).toContain('test1=value1; Path=/; Secure')
    expect(setCookieHeader).toContain('test2=value2; Path=/handler; HttpOnly')
  })

  it('should support formData and redirect', async () => {
    const browser = await next.browser('/server')

    await browser.eval(`document.getElementById('name').value = 'test'`)
    await browser.elementByCss('#submit').click()

    await retry(async () => {
      expect(await browser.url()).toBe(
        `${next.url}/header?name=test&hidden-info=hi`
      )
    })
  })

  it('should support .bind', async () => {
    const browser = await next.browser('/server')

    await browser.eval(`document.getElementById('n').value = '123'`)
    await browser.elementByCss('#minus-one').click()

    await retry(async () => {
      expect(await browser.url()).toBe(`${next.url}/header?result=122`)
    })
  })

  it('should support chained .bind', async () => {
    const browser = await next.browser('/server')

    await browser.elementByCss('#add3').click()

    await retry(async () => {
      expect(await browser.url()).toBe(`${next.url}/header?result=6`)
    })
  })

  it('should support notFound (javascript disabled)', async () => {
    const browser = await next.browser('/server', {
      // TODO we should also test this with javascript on but not-found is not implemented yet.
      disableJavaScript: true,
    })

    await browser.elementByCss('#nowhere').click()

    await retry(async () => {
      expect(await browser.elementByCss('h1').text()).toBe('my-not-found')
    })
  })

  it('should support notFound', async () => {
    const browser = await next.browser('/server')

    await browser.elementByCss('#nowhere').click()

    // Until not-found page is resolved
    await retry(async () => {
      expect(await browser.elementByCss('h1').text()).toBe('my-not-found')
    })

    // Should have default noindex meta tag
    expect(
      await browser.elementByCss('meta[name="robots"]').getAttribute('content')
    ).toBe('noindex')
  })

  it('should support uploading files', async () => {
    const logs: string[] = []
    next.on('stdout', (log) => {
      logs.push(log)
    })
    next.on('stderr', (log) => {
      logs.push(log)
    })

    const browser = await next.browser('/server')

    // Fake a file to upload
    await browser.eval(`
      const file = new File(['hello'], 'hello你好テスト.txt', { type: 'text/plain' });
      const list = new DataTransfer();
      list.items.add(file);
      document.getElementById('file').files = list.files;
    `)

    await browser.elementByCss('#upload').click()

    // we don't have access to runtime logs on deploy
    if (!isNextDeploy) {
      await retry(() => {
        expect(
          logs.some((log) =>
            log.includes('File name: hello你好テスト.txt size: 5')
          )
        ).toBe(true)
      })
    }
  })

  it('should support hoc auth wrappers', async () => {
    const browser = await next.browser('/header')
    await browser.eval(`document.cookie = 'auth=0'`)

    await browser.elementByCss('#authed').click()

    await retry(async () => {
      if (isNextDev) {
        expect(await browser.elementByCss('h1').text()).toBe(
          'Error: Unauthorized request'
        )
      } else {
        expect(await browser.elementByCss('h1').text()).toBe(GENERIC_RSC_ERROR)
      }
    })

    await browser.eval(`document.cookie = 'auth=1'`)

    await browser.elementByCss('#authed').click()

    await retry(async () => {
      expect(await browser.elementByCss('h1').text()).toBe(
        'Prefix: HELLO, WORLD'
      )
    })
  })

  it('should support importing actions in client components', async () => {
    const browser = await next.browser('/client')

    const cnt = await browser.elementById('count').text()
    expect(cnt).toBe('0')

    await browser.elementByCss('#inc').click()
    await retry(async () => {
      expect(await browser.elementById('count').text()).toBe('1')
    })

    await browser.elementByCss('#inc').click()
    await retry(async () => {
      expect(await browser.elementById('count').text()).toBe('2')
    })

    await browser.elementByCss('#double').click()
    await retry(async () => {
      expect(await browser.elementById('count').text()).toBe('4')
    })
    await browser.elementByCss('#dec').click()
    await retry(async () => {
      expect(await browser.elementById('count').text()).toBe('3')
    })
  })

  // Skip in deployment mode: there might be multiple function instances with their own
  // app/shared/action.js and thus multiple instances of the counter.
  if (!isNextDeploy) {
    it('should support importing the same action module instance in both server and action layers', async () => {
      const browser = await next.browser('/shared')

      const v = await browser.elementByCss('#value').text()
      expect(v).toBe('Value = 0')

      await browser.elementByCss('#server-inc').click()
      await retry(async () => {
        expect(await browser.elementByCss('#value').text()).toBe('Value = 1')
      })

      await browser.elementByCss('#client-inc').click()
      await retry(async () => {
        expect(await browser.elementByCss('#value').text()).toBe('Value = 2')
      })
    })
  }

  it('should be possible to catch network errors', async () => {
    const browser = await next.browser('/catching-error', {
      beforePageLoad(page) {
        page.route('**/catching-error', (route) => {
          if (route.request().method() !== 'POST') {
            route.fallback()
            return
          }

          route.abort('internetdisconnected')
        })
      },
    })

    await browser.elementById('good-action').click()

    // verify that the app didn't crash after the error was thrown
    expect(await browser.elementById('submitted-msg').text()).toBe('Submitted!')

    // Verify that the catch log was printed
    const logs = await browser.log()
    expect(
      logs.some((log) => log.message === 'error caught in user code')
    ).toBe(true)
  })

  it('should be possible to catch regular errors', async () => {
    const browser = await next.browser('/catching-error')

    await browser.elementById('bad-action').click()

    // verify that the app didn't crash after the error was thrown
    expect(await browser.elementById('submitted-msg').text()).toBe('Submitted!')

    // Verify that the catch log was printed
    const logs = await browser.log()
    expect(
      logs.some((log) => log.message === 'error caught in user code')
    ).toBe(true)
  })

  // we don't have access to runtime logs on deploy
  if (!isNextDeploy) {
    it('should keep action instances identical', async () => {
      const logs: string[] = []
      next.on('stdout', (log) => {
        logs.push(log)
      })

      const browser = await next.browser('/identity')

      await browser.elementByCss('button').click()

      await retry(() => {
        expect(logs.join('')).toContain('result: true')
      })
    })
  }

  if (isNextStart) {
    it('should not expose action content in sourcemaps', async () => {
      // We check all sourcemaps in the `static` folder for sensitive information given that chunking
      const sourcemaps = await listClientChunks(
        join(next.testDir, next.distDir)
      ).then((files) =>
        Promise.all(
          files
            .filter((f) => f.endsWith('.js.map'))
            .map((f) =>
              fs.readFile(join(next.testDir, next.distDir, f), {
                encoding: 'utf8',
              })
            )
        )
      )

      expect(sourcemaps).not.toBeEmpty()

      for (const sourcemap of sourcemaps) {
        expect(sourcemap).not.toContain('this_is_sensitive_info')
      }
    })
  }

  if (isNextDev) {
    describe('"use server" export values', () => {
      it('should error when exporting non async functions at build time', async () => {
        const filePath = 'app/server/actions.js'
        const origContent = await next.readFile(filePath)

        try {
          const browser = await next.browser('/server')

          const cnt = await browser.elementByCss('h1').text()
          expect(cnt).toBe('0')

          // This can be caught by SWC directly
          await next.patchFile(
            filePath,
            origContent + '\n\nexport const foo = 1'
          )

          await waitForRedbox(browser)
          expect(await getRedboxSource(browser)).toContain(
            'Only async functions are allowed to be exported in a "use server" file.'
          )
        } finally {
          await next.patchFile(filePath, origContent)
        }
      })
    })

    describe('HMR', () => {
      it('should support updating the action', async () => {
        const filePath = 'app/server/actions-3.js'
        const origContent = await next.readFile(filePath)

        try {
          const browser = await next.browser('/server')

          const cnt = await browser.elementById('count').text()
          expect(cnt).toBe('0')

          await browser.elementByCss('#inc').click()
          await retry(async () => {
            expect(await browser.elementById('count').text()).toBe('1')
          })

          await next.patchFile(
            filePath,
            origContent.replace('return value + 1', 'return value + 1000')
          )

          await retry(async () => {
            await browser.elementByCss('#inc').click()
            await browser.waitForIdleNetwork()
            const val = Number(await browser.elementById('count').text())
            // An unrelated Fast Refresh can reload the page while the test is
            // running, resetting the counter before the updated action runs.
            expect(val).toBeGreaterThanOrEqual(1000)
          }, 10_000)
        } finally {
          await next.patchFile(filePath, origContent)
        }
      })
    })

    it('should bundle external libraries if they are on the action layer', async () => {
      await next.fetch('/client')
      const pageBundle = await fs.readFile(
        join(next.testDir, next.distDir, 'server', 'app', 'client', 'page.js'),
        { encoding: 'utf8' }
      )
      if (isTurbopack) {
        const chunkPaths = pageBundle.matchAll(/R\.c\("([^"]*)"\)/g)
        const reads = [...chunkPaths].map(async (match) => {
          const bundle = await fs.readFile(
            join(next.testDir, next.distDir, ...match[1].split(/[\\/]/g)),
            { encoding: 'utf8' }
          )
          return bundle.includes('node_modules/nanoid/index.js')
        })

        expect(await Promise.all(reads)).toContain(true)
      } else {
        expect(pageBundle).toContain('node_modules/nanoid/index.js')
      }
    })
  }

  describe('encryption', () => {
    it('should send encrypted values from the closed over closure', async () => {
      const res = await next.fetch('/encryption')
      const html = await res.text()
      expect(html).not.toContain('qwerty123')
      expect(html).not.toContain('some-module-level-encryption-value')
    })

    it('should be able to resolve other server actions and client components', async () => {
      const browser = await next.browser('/encryption')
      expect(await browser.elementByCss('p').text()).toBe('initial')
      await browser.elementByCss('button').click()

      await retry(async () => {
        expect(await browser.elementByCss('p').text()).toBe('hello from client')
      })
    })
  })

  describe('server actions render client components', () => {
    describe('server component imported action', () => {
      it('should support importing client components from actions', async () => {
        const browser = await next.browser(
          '/server/action-return-client-component'
        )
        expect(
          await browser
            .elementByCss('#trigger-component-load')
            .click()
            .waitForElementByCss('#client-component')
            .text()
        ).toBe('Hello World')
      })
    })

    // Server Component -> Client Component -> Server Action (imported from client component) -> Import Client Component is not not supported yet.
    describe.skip('client component imported action', () => {
      it('should support importing client components from actions', async () => {
        const browser = await next.browser(
          '/client/action-return-client-component'
        )
        expect(
          await browser
            .elementByCss('#trigger-component-load')
            .click()
            .waitForElementByCss('#client-component')
            .text()
        ).toBe('Hello World')
      })
    })
  })
})
