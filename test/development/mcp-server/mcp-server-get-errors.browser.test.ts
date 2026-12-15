import { FileRef, nextTestSetup } from 'e2e-utils'
import path from 'path'
import { retry } from 'next-test-utils'
import stripAnsi from 'strip-ansi'
import { launchStandaloneSession } from './test-utils'
import { callGetErrorsAt } from './mcp-server-get-errors.util'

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
    await next.browser('/build-error', { waitHydration: false })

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
      const [session1, session2] = await retry(async () => {
        const sessionId = 'test-multi-' + Date.now()
        const { sessionErrors } = JSON.parse(await callGetErrors(sessionId))
        expect(sessionErrors.length).toBeGreaterThanOrEqual(2)
        return ['/runtime-error', '/runtime-error-2'].map((url) => {
          const session = sessionErrors.find(
            (s: { url: string }) => s.url === url
          )
          expect(session?.runtimeErrors).toHaveLength(1)
          return session
        })
      })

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
