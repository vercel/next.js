import { FileRef, nextTestSetup } from 'e2e-utils'
import path from 'path'
import { retry, debugPrint, getFullUrl } from 'next-test-utils'
import stripAnsi from 'strip-ansi'
import { chromium, firefox, webkit } from 'playwright'
import type { Browser } from 'playwright'
import WebSocket from 'ws'

async function callGetErrorsAt(
  url: string,
  id: string,
  args: Record<string, unknown> = {}
) {
  const response = await fetch(`${url}/_next/mcp`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    },
    body: JSON.stringify({
      jsonrpc: '2.0',
      id,
      method: 'tools/call',
      params: { name: 'get_errors', arguments: args },
    }),
  })

  const text = await response.text()
  const match = text.match(/data: ({.*})/s)
  const result = JSON.parse(match![1])
  return result.result?.content?.[0]?.text
}

async function connectToHmr(url: string) {
  const socket = new WebSocket(`${url.replace(/^http/, 'ws')}/_next/hmr`)
  await new Promise<void>((resolve, reject) => {
    socket.once('open', () => resolve())
    socket.once('error', reject)
  })
  return socket
}

describe('mcp-server get_errors tool without a browser session', () => {
  const { next } = nextTestSetup({
    files: new FileRef(path.join(__dirname, 'fixtures', 'default-template')),
  })

  async function getErrors(id: string) {
    return JSON.parse(await callGetErrorsAt(next.url, id))
  }

  it('should report browserConnected: false and no errors for a clean app', async () => {
    const errors = await getErrors('no-browser-clean')
    expect(errors).toMatchInlineSnapshot(`
      {
        "browserConnected": false,
        "buildErrors": [],
        "configErrors": [],
        "error": "No browser sessions connected. Open the app in a browser to include errors from its dev overlay.",
        "serverErrors": [],
        "sessionErrors": [],
      }
    `)
  })

  it('should return server runtime errors', async () => {
    const res = await next.fetch('/runtime-error')
    expect(res.status).toBe(500)

    await retry(async () => {
      const errors = await getErrors('no-browser-server-error-' + Date.now())
      expect(errors.browserConnected).toBe(false)
      expect(errors.sessionErrors).toEqual([])
      // One failed request is recorded once.
      expect(errors.serverErrors).toHaveLength(1)
      expect(errors.serverErrors).toContainEqual(
        expect.objectContaining({
          name: 'Error',
          message: 'Test runtime error',
          stack: expect.stringContaining('Test runtime error'),
          timestamp: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
          route: '/runtime-error',
        })
      )
    })
  })

  it('should return unhandled rejections as server runtime errors', async () => {
    const res = await next.fetch('/unhandled-rejection')
    expect(res.status).toBe(200)

    await retry(async () => {
      const errors = await getErrors('no-browser-rejection-' + Date.now())
      expect(errors.serverErrors).toContainEqual(
        expect.objectContaining({
          message: 'Test unhandled rejection',
          timestamp: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        })
      )
    })
  })

  it('should return non-Error rejection reasons without failing', async () => {
    const res = await next.fetch('/unhandled-rejection-non-error')
    expect(res.status).toBe(200)

    await retry(async () => {
      const errors = await getErrors('no-browser-non-error-' + Date.now())
      expect(errors.serverErrors).toContainEqual(
        expect.objectContaining({
          message: expect.stringContaining('TEST_PLAIN_OBJECT_REJECTION'),
          stack: null,
        })
      )
      expect(errors.serverErrors).toContainEqual(
        expect.objectContaining({
          message: expect.stringContaining('[Object: null prototype]'),
        })
      )
    })
  })

  it('should keep only the 20 most recent server runtime errors', async () => {
    for (let i = 0; i < 25; i++) {
      await next.fetch('/runtime-error')
    }

    await retry(async () => {
      const errors = await getErrors('no-browser-capacity-' + Date.now())
      expect(errors.serverErrors).toHaveLength(20)
      // The oldest errors (including the unhandled rejection) were dropped.
      expect(
        errors.serverErrors.every(
          (e: { message: string }) => e.message === 'Test runtime error'
        )
      ).toBe(true)
    })
  })

  it('should keep server errors across route requests and clear them after a code change', async () => {
    const failed = await next.fetch('/runtime-error')
    expect(failed.status).toBe(500)
    await failed.text()

    const other = await next.fetch('/')
    expect(other.status).toBe(200)
    await other.text()

    await retry(async () => {
      const errors = await getErrors('server-error-before-edit-' + Date.now())
      expect(errors.serverErrors).toContainEqual(
        expect.objectContaining({
          message: 'Test runtime error',
          route: '/runtime-error',
        })
      )
    })

    await next.patchFile(
      'app/runtime-error/page.tsx',
      `export default function Page() { return <p>Fixed</p> }`,
      async () => {
        // The old code can serve requests until the rebuild is done, and they
        // record the error again. It is gone once the fixed page is served.
        await retry(async () => {
          const fixed = await next.fetch('/runtime-error')
          await fixed.text()
          expect(fixed.status).toBe(200)

          const errors = await getErrors(
            'server-error-after-edit-' + Date.now()
          )
          expect(errors.browserConnected).toBe(false)
          expect(errors.serverErrors).toEqual([])
        })
      }
    )
  })

  // Run these before compiling the invalid build-error fixture. Turbopack
  // can report a compiled route's build error on other routes, blocking their
  // renders from reaching the runtime error we want to collect here.
  it('should still return server errors when a connected browser does not respond', async () => {
    // A bare HMR connection counts as a browser session.
    const socket = await connectToHmr(next.url)
    try {
      await retry(async () => {
        const response = await next.fetch('/runtime-error')
        expect(response.status).toBe(500)
        await response.text()

        const errors = await getErrors('unresponsive-browser-' + Date.now())
        expect(errors.browserConnected).toBe(true)
        expect(errors.error).toBeUndefined()
        expect(errors.note).toContain(
          'Could not collect errors from the connected browser sessions'
        )
        expect(errors.sessionErrors).toEqual([])
        expect(errors.serverErrors).toContainEqual(
          expect.objectContaining({
            route: '/runtime-error',
            message: 'Test runtime error',
          })
        )
      }, 20_000)
    } finally {
      socket.terminate()
    }
  })

  it('can read server errors and validation without querying connected tabs', async () => {
    const socket = await connectToHmr(next.url)
    const requests: string[] = []
    try {
      socket.on('message', (message, isBinary) => {
        if (!isBinary) requests.push(JSON.parse(message.toString()).type)
      })
      const server = JSON.parse(
        await callGetErrorsAt(next.url, 'server', { scope: 'server' })
      )
      expect(server.browserConnected).toBe(true)
      expect(server.sessionErrors).toEqual([])
      const progress = JSON.parse(
        await callGetErrorsAt(next.url, 'progress', {
          scope: 'validation',
          validationRequestIds: ['abcdef01'],
        })
      )
      expect(progress).toEqual({ validation: {} })
      expect(requests).not.toContain('requestCurrentErrorState')
    } finally {
      socket.terminate()
    }
  })

  it('should disclose when only some connected browser sessions respond', async () => {
    const responding = await connectToHmr(next.url)
    let unresponsive: WebSocket | undefined
    try {
      unresponsive = await connectToHmr(next.url)
      responding.on('message', (message, isBinary) => {
        if (isBinary) return
        const { type, requestId } = JSON.parse(message.toString())
        if (type !== 'requestCurrentErrorState') return
        responding.send(
          JSON.stringify({
            event: 'mcp-error-state-response',
            requestId,
            errorState: null,
            url: next.url,
          })
        )
      })

      await retry(async () => {
        const response = await next.fetch('/runtime-error')
        expect(response.status).toBe(500)
        await response.text()

        const errors = await getErrors('partial-browser-' + Date.now())
        expect(errors.browserConnected).toBe(true)
        expect(errors.note).toContain('1 of 2 browser sessions responded')
        expect(errors.sessionErrors).toEqual([])
        expect(errors.serverErrors).toContainEqual(
          expect.objectContaining({
            route: '/runtime-error',
            message: 'Test runtime error',
          })
        )
      })
    } finally {
      responding.terminate()
      unresponsive?.terminate()
    }
  })

  // Edge Runtime is incompatible with Cache Components.
  // @force-gate !cacheComponents
  it('should report a failed Edge request once with its route', async () => {
    await next.patchFile(
      'app/edge-runtime-error/route.ts',
      `export const runtime = 'edge'
export function GET() {
  throw new Error('Test Edge request failure')
}
`,
      async () => {
        // The dev server may serve the new route a moment after the write.
        await retry(async () => {
          const res = await next.fetch('/edge-runtime-error')
          await res.text()
          expect(res.status).toBe(500)
        })

        await retry(async () => {
          const errors = await getErrors('no-browser-edge-' + Date.now())
          expect(errors.browserConnected).toBe(false)
          expect(
            errors.serverErrors.filter(
              (error: { message: string }) =>
                error.message === 'Test Edge request failure'
            )
          ).toEqual([
            expect.objectContaining({
              route: '/edge-runtime-error',
              stack: expect.stringContaining('Test Edge request failure'),
            }),
          ])
        })
      }
    )
  })

  // Turbopack prints a compilation warning when the route compiles. Only
  // Turbopack reports this module format mismatch.
  // @force-gate turbopack
  it('should not print compilation warnings again on each call', async () => {
    const warning = 'Specified module format (EcmaScript Modules)'
    const countWarnings = () =>
      stripAnsi(next.cliOutput).split(warning).length - 1

    await next.patchFile(
      'app/compilation-warning/esm/package.json',
      '{ "type": "module" }\n',
      async () => {
        await next.patchFile(
          'app/compilation-warning/esm/cjs.js',
          'module.exports = { value: 1 }\n',
          async () => {
            await next.patchFile(
              'app/compilation-warning/page.tsx',
              `import * as lib from './esm/cjs.js'
export default function Page() {
  return <p>{Object.keys(lib).length}</p>
}
`,
              async () => {
                await retry(async () => {
                  const res = await next.fetch('/compilation-warning')
                  await res.text()
                  expect(res.status).toBe(200)
                  expect(countWarnings()).toBeGreaterThan(0)
                })
                const printed = countWarnings()

                for (let i = 0; i < 3; i++) {
                  const errors = await getErrors(
                    `no-browser-warning-${i}-${Date.now()}`
                  )
                  expect(errors.browserConnected).toBe(false)
                }

                expect(countWarnings()).toBe(printed)
              }
            )
          }
        )
      }
    )
  })

  it('should return build errors of compiled routes and clear them when fixed', async () => {
    await next.fetch('/build-error')

    await retry(async () => {
      const errors = await getErrors('no-browser-build-error-' + Date.now())
      expect(errors.browserConnected).toBe(false)
      expect(errors.buildErrors.length).toBeGreaterThan(0)
      expect(
        errors.buildErrors.some((e: { message: string }) =>
          stripAnsi(e.message).includes('build-error/page.tsx')
        )
      ).toBe(true)
      // Compilation errors are reported as build errors only.
      expect(
        errors.serverErrors.some((e: { message: string; stack: string }) =>
          stripAnsi(`${e.message}\n${e.stack}`).includes('build-error/page.tsx')
        )
      ).toBe(false)
    })

    await next.patchFile(
      'app/build-error/page.tsx',
      `export default function BuildErrorPage() {
  return <div>Page</div>
}
`,
      async () => {
        await retry(async () => {
          await next.fetch('/build-error')
          const errors = await getErrors('no-browser-build-fixed-' + Date.now())
          expect(errors.buildErrors).toEqual([])
        })
      }
    )
  })

  // webpack drops the other errors of a compiler when one of them looks like a
  // syntax error, unless formatted verbosely. Turbopack reports issues per
  // route and doesn't report this unclosed CSS block as an error.
  // @force-gate webpack
  it('should return the build errors of all compiled routes when one has a syntax error', async () => {
    await next.patchFile(
      'app/css-syntax-error/broken.css',
      '.broken { color: red;\n',
      async () => {
        await next.patchFile(
          'app/css-syntax-error/page.tsx',
          `import './broken.css'
export default function Page() {
  return <p>css syntax error</p>
}
`,
          async () => {
            await next.patchFile(
              'app/missing-module/missing-import.css',
              "@import './this-file-does-not-exist-mcp.css';\n",
              async () => {
                await next.patchFile(
                  'app/missing-module/page.tsx',
                  // CSS is only compiled by the client compiler, so this
                  // error and the syntax error are reported together.
                  `import './missing-import.css'
export default function Page() {
  return <p>missing module</p>
}
`,
                  async () => {
                    await retry(async () => {
                      await next.fetch('/css-syntax-error')
                      await next.fetch('/missing-module')
                      const errors = await getErrors(
                        'no-browser-multiple-build-errors-' + Date.now()
                      )
                      const messages = errors.buildErrors
                        .map((e: { message: string }) => stripAnsi(e.message))
                        .join('\n')
                      expect(messages).toContain('broken.css')
                      expect(messages).toContain(
                        'this-file-does-not-exist-mcp.css'
                      )
                    })
                  }
                )
              }
            )
          }
        )
      }
    )
  })

  it('should return next.config errors and reset server errors on restart', async () => {
    const originalConfig = await next.readFile('next.config.js')
    await next.stop()
    await next.patchFile(
      'next.config.js',
      `module.exports = {
  experimental: {
    invalidTestProperty: 'this should cause a validation warning',
  },
}`
    )
    try {
      await next.start()

      await retry(async () => {
        const errors = await getErrors('no-browser-config-error-' + Date.now())
        expect(errors.browserConnected).toBe(false)
        expect(errors.configErrors.length).toBeGreaterThan(0)
        expect(errors.configErrors[0].message).toContain('invalidTestProperty')
        // The server runtime errors of the previous dev server are gone.
        expect(errors.serverErrors).toEqual([])
      })
    } finally {
      await next.stop()
      await next.patchFile('next.config.js', originalConfig)
      await next.start()
    }
  })
})

describe('mcp-server get_errors tool', () => {
  const { next } = nextTestSetup({
    files: new FileRef(path.join(__dirname, 'fixtures', 'default-template')),
    // The config-warning test controls both options explicitly.
    env: {
      __NEXT_CACHE_COMPONENTS: 'false',
      __NEXT_PARTIAL_PREFETCHING: 'false',
    },
  })

  function callGetErrors(id: string) {
    return callGetErrorsAt(next.url, id)
  }

  it('reports config errors before a browser connects and clears them after a fix', async () => {
    const originalConfig = await next.readFile('next.config.js')
    await next.stop()
    try {
      await next.patchFile(
        'next.config.js',
        'module.exports = { experimental: { invalidTestProperty: true } }'
      )
      await next.start()

      const disconnected = JSON.parse(await callGetErrors('test-config-error'))
      expect(disconnected).toMatchObject({
        configErrors: [
          { message: expect.stringContaining('invalidTestProperty') },
        ],
        error: expect.stringContaining('No browser sessions connected'),
        sessionErrors: [],
      })

      const browser = await next.browser('/')
      try {
        await retry(async () => {
          const connected = JSON.parse(
            await callGetErrors('test-config-connected')
          )
          expect(connected.error).toBeUndefined()
          expect(connected.configErrors).toEqual(disconnected.configErrors)
        })
      } finally {
        await browser.close()
      }
    } finally {
      await next.stop()
      await next.patchFile('next.config.js', originalConfig)
      await next.start()
    }

    const fixed = JSON.parse(await callGetErrors('test-config-fixed'))
    expect(fixed).toMatchObject({
      configErrors: [],
      error: expect.stringContaining('No browser sessions connected'),
      sessionErrors: [],
    })
  })

  it('reports compatibility warnings with and without a connected browser', async () => {
    const originalConfig = await next.readFile('next.config.js')
    await next.stop()

    try {
      await next.patchFile(
        'next.config.js',
        'module.exports = { cacheComponents: true, experimental: { useCache: true } }'
      )
      await next.start()

      const disconnected = JSON.parse(await callGetErrors('config-warnings'))
      expect(disconnected.configErrors).toEqual(
        expect.arrayContaining([
          {
            name: 'Warning',
            message: expect.stringContaining(
              'Set `partialPrefetching` to either `true` or `false`.'
            ),
            stack: null,
          },
          {
            name: 'Warning',
            message: expect.stringContaining(
              '`experimental.useCache` is no longer needed'
            ),
            stack: null,
          },
        ])
      )

      const browser = await next.browser('/')
      try {
        await retry(async () => {
          const connected = JSON.parse(
            await callGetErrors('config-warnings-browser')
          )
          expect(connected.error).toBeUndefined()
          expect(connected.configErrors).toEqual(disconnected.configErrors)
        })
      } finally {
        await browser.close()
      }
    } finally {
      await next.stop()
      await next.patchFile('next.config.js', originalConfig)
      await next.start()
    }

    const fixed = JSON.parse(await callGetErrors('config-warnings-fixed'))
    expect(fixed.configErrors).toEqual([])
  })

  it('should return no errors for clean page', async () => {
    await next.browser('/')
    const errorsText = await callGetErrors('test-1')
    const errors = JSON.parse(errorsText)
    expect(errors).toMatchInlineSnapshot(`
      {
        "browserConnected": true,
        "buildErrors": [],
        "configErrors": [],
        "loadedPages": [
          "/",
        ],
        "serverErrors": [],
        "sessionErrors": [],
      }
    `)
  })

  it('should capture runtime errors with source-mapped stack frames', async () => {
    const browser = await next.browser('/')
    await browser.elementByCss('a[href="/runtime-error"]').click()

    let errors: any = null
    await retry(async () => {
      const sessionId = 'test-2-' + Date.now()
      const errorsText = await callGetErrors(sessionId)
      errors = JSON.parse(errorsText)
      expect(errors.sessionErrors).toHaveLength(1)
      expect(errors.sessionErrors[0].runtimeErrors).toHaveLength(1)
    })

    expect(errors.sessionErrors[0]).toMatchObject({
      url: '/runtime-error',
      buildError: null,
      runtimeErrors: [
        {
          type: 'runtime',
          errorName: 'Error',
          message: 'Test runtime error',
          stack: expect.arrayContaining([
            expect.objectContaining({
              file: expect.stringContaining('app/runtime-error/page.tsx'),
              methodName: 'RuntimeErrorPage',
            }),
          ]),
        },
      ],
    })
  })

  it('should capture build errors when directly visiting error page', async () => {
    await next.browser('/build-error')

    let errors: any = null
    await retry(async () => {
      const sessionId = 'test-4-' + Date.now()
      const errorsText = await callGetErrors(sessionId)
      errors = JSON.parse(errorsText)
      expect(errors.sessionErrors).toHaveLength(1)
      expect(errors.sessionErrors[0].buildError).toBeTruthy()
    })

    expect(errors.sessionErrors[0]).toMatchObject({
      url: '/build-error',
      buildError: expect.any(String),
    })

    // Check the build error contains the expected syntax error message
    expect(stripAnsi(errors.sessionErrors[0].buildError)).toContain(
      'Unexpected token. Did you mean'
    )
    expect(stripAnsi(errors.sessionErrors[0].buildError)).toContain(
      'build-error/page.tsx'
    )
  })

  it('should capture errors from multiple browser sessions', async () => {
    // Restart the server
    await next.stop()
    await next.start()

    // Open two independent browser sessions concurrently
    const [s1, s2] = await Promise.all([
      launchStandaloneSession(next.url, '/runtime-error'),
      launchStandaloneSession(next.url, '/runtime-error-2'),
    ])

    try {
      // Wait for server to be ready
      await new Promise((resolve) => setTimeout(resolve, 1000))
      let errors: any = null
      await retry(async () => {
        const sessionId = 'test-multi-' + Date.now()
        const errorsText = await callGetErrors(sessionId)
        errors = JSON.parse(errorsText)
        // Check that we have at least the 2 sessions we created
        expect(errors.sessionErrors.length).toBeGreaterThanOrEqual(2)
        // Ensure both our sessions are present
        const urls = errors.sessionErrors.map((s: any) => s.url)
        expect(urls).toContain('/runtime-error')
        expect(urls).toContain('/runtime-error-2')
      })

      // Find each session's errors
      const session1 = errors.sessionErrors.find(
        (s: any) => s.url === '/runtime-error'
      )
      const session2 = errors.sessionErrors.find(
        (s: any) => s.url === '/runtime-error-2'
      )

      expect(session1).toMatchObject({
        url: '/runtime-error',
        runtimeErrors: [
          {
            type: 'runtime',
            message: 'Test runtime error',
            stack: expect.arrayContaining([
              expect.objectContaining({
                file: expect.stringContaining('app/runtime-error/page.tsx'),
                methodName: 'RuntimeErrorPage',
              }),
            ]),
          },
        ],
      })

      expect(session2).toMatchObject({
        url: '/runtime-error-2',
        runtimeErrors: [
          {
            type: 'runtime',
            message: 'Test runtime error 2',
            stack: expect.arrayContaining([
              expect.objectContaining({
                file: expect.stringContaining('app/runtime-error-2/page.tsx'),
                methodName: 'RuntimeErrorPage',
              }),
            ]),
          },
        ],
      })
    } finally {
      await s1.close()
      await s2.close()
    }
  })
})

/**
 * Minimal standalone browser session launcher for testing multiple concurrent browser tabs.
 * The standard test harness (next.browser) uses a singleton browser instance which doesn't
 * support concurrent tabs needed for testing errors across multiple browser sessions.
 */
async function launchStandaloneSession(
  appPortOrUrl: string | number,
  url: string
) {
  const headless = !!process.env.HEADLESS
  const browserName = (process.env.BROWSER_NAME || 'chrome').toLowerCase()

  let browser: Browser
  if (browserName === 'safari') {
    browser = await webkit.launch({ headless })
  } else if (browserName === 'firefox') {
    browser = await firefox.launch({ headless })
  } else {
    browser = await chromium.launch({ headless })
  }

  const context = await browser.newContext()
  const page = await context.newPage()

  const fullUrl = getFullUrl(appPortOrUrl, url)
  debugPrint(`Loading standalone browser with ${fullUrl}`)

  page.on('pageerror', (error) => debugPrint('Standalone page error', error))

  await page.goto(fullUrl, { waitUntil: 'load' })
  debugPrint(`Loaded standalone browser with ${fullUrl}`)

  return {
    page,
    close: async () => {
      await page.close().catch(() => {})
      await context.close().catch(() => {})
      await browser.close().catch(() => {})
    },
  }
}

describe('mcp-server get_errors tool with Cache Components', () => {
  const { next } = nextTestSetup({
    files: new FileRef(
      path.join(__dirname, 'fixtures', 'cache-components-app')
    ),
  })

  async function getErrors(id: string) {
    return JSON.parse(await callGetErrorsAt(next.url, id))
  }

  it('should return dev validation errors with their route, without a browser', async () => {
    // Requested first, so its validation has run by the time the blocking
    // route's finding, from a later request, is recorded.
    const streaming = await next.fetch('/streaming')
    expect(streaming.status).toBe(200)
    await streaming.text()

    const blocking = await next.fetch('/blocking')
    expect(blocking.status).toBe(200)
    await blocking.text()

    // Validation finishes after the response.
    await retry(async () => {
      const errors = await getErrors('validation-' + Date.now())
      // Only the blocking route: one that streams its uncached data is not
      // reported.
      expect(errors.serverErrors).toEqual([
        expect.objectContaining({
          message: expect.stringContaining(
            'Next.js encountered uncached data during prerendering'
          ),
          route: '/blocking',
        }),
      ])
      // Like the terminal output: the source-mapped frame and its code frame.
      const stack = stripAnsi(errors.serverErrors[0].stack ?? '')
      expect(stack).toContain('app/blocking/page.tsx')
      expect(stack).toMatch(/^\s*>\s*\d+ \|/m)
    })
  })
})
