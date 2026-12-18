import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'
import { observe, waitForError } from './runtime-error-events.util'

describe('runtime-error-events', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    nextConfig: { experimental: { exposeRuntimeErrorsToHMR: true } },
  })

  it.each([
    ['/segment', 'segment failed', 'Segment fallback'],
    ['/class', 'class failed', 'Class fallback'],
    ['/catch', 'catch failed', 'Catch fallback'],
  ])('reports a custom boundary at %s', async (pathname, message, fallback) => {
    const observer = await observe(next.url)
    try {
      const browser = await next.browser(pathname)
      if (pathname !== '/segment') {
        await browser.elementByCss('#throw').click()
      }
      await waitForError(observer, pathname, message, 'custom')
      expect(await browser.elementByCss('#fallback').text()).toBe(fallback)
    } finally {
      observer.close()
    }
  })

  it.each(['event', 'rejection'])(
    'reports %s errors without a catching boundary',
    async (kind) => {
      const observer = await observe(next.url)
      try {
        const browser = await next.browser('/events')
        try {
          await browser.elementByCss(`#${kind}`).click()
          await waitForError(observer, '/events', `${kind} failed`, undefined)
          expect(await browser.elementByCss('#content').text()).toBe(
            'Usable preview'
          )
        } finally {
          await browser.close()
        }
      } finally {
        observer.close()
      }
    }
  )

  it('deduplicates Strict Mode render errors in the reported snapshot', async () => {
    const observer = await observe(next.url)
    try {
      await next.browser('/strict-mode')
      const state = await waitForError(
        observer,
        '/strict-mode',
        'strict render complete',
        undefined
      )
      expect(
        state.errors.filter((error) => error.message === 'strict render failed')
      ).toHaveLength(1)
    } finally {
      observer.close()
    }
  })

  it('retains boundary metadata when a previously logged Error is thrown', async () => {
    const observer = await observe(next.url)
    try {
      const browser = await next.browser('/reused')
      await browser.elementByCss('#log').click()
      await waitForError(observer, '/reused', 'reused error', undefined)
      await browser.elementByCss('#throw').click()
      const state = await waitForError(
        observer,
        '/reused',
        'reused error',
        'custom'
      )
      expect(state.errors).toEqual(
        expect.arrayContaining([
          expect.objectContaining({ message: 'reused error', type: 'console' }),
          expect.objectContaining({
            message: 'reused error',
            type: 'runtime',
            boundary: { kind: 'custom', name: 'Boundary' },
          }),
        ])
      )
      expect(await browser.elementByCss('#fallback').text()).toBe('Caught')
    } finally {
      observer.close()
    }
  })

  it('keeps hydration recovery distinct from an uncaught error', async () => {
    const observer = await observe(next.url)
    try {
      const browser = await next.browser('/hydration')
      await retry(() => {
        const errors = observer.messages
          .filter((state) => state.pathname === '/hydration')
          .flatMap((state) => state.errors)
        const error = errors.find((error) => error.type === 'recoverable')
        expect(error).toBeDefined()
        expect(error!.fatal).toBe(false)
        expect(error!.boundary).toBeUndefined()
      })
      expect(await browser.elementByCss('#content').text()).toBe('client text')
    } finally {
      observer.close()
    }
  })

  it('reports a non-Error App Router render failure', async () => {
    const observer = await observe(next.url)
    try {
      await next.browser('/non-error')
      const state = await waitForError(
        observer,
        '/non-error',
        'non-Error render failed',
        'default-global'
      )
      const error = state.errors.find(
        (error) => error.message === 'non-Error render failed'
      )!
      expect(error.errorName).toBe('Error')
    } finally {
      observer.close()
    }
  })

  it('reports Next root callback failures as fatal without a catching boundary', async () => {
    const observer = await observe(next.url)
    try {
      const browser = await next.browser('/uncaught')
      await browser.elementByCss('#throw').click()
      await waitForError(
        observer,
        '/uncaught',
        'uncaught root failed',
        undefined,
        true
      )
      expect(await browser.elementByCss('#content').text()).toBe(
        'Main app still mounted'
      )
    } finally {
      observer.close()
    }
  })
  it('promotes a logged error to fatal while preserving its boundary', async () => {
    const observer = await observe(next.url)
    try {
      const browser = await next.browser('/promote')
      await browser.elementByCss('#log').click()
      await waitForError(
        observer,
        '/promote',
        'promoted error',
        undefined,
        false
      )
      await browser.elementByCss('#throw').click()
      const state = await waitForError(
        observer,
        '/promote',
        'promoted error',
        'default-global',
        true
      )
      expect(
        state.errors.filter((error) => error.message === 'promoted error')
      ).toHaveLength(1)
    } finally {
      observer.close()
    }
  })
})

describe('runtime-error-events with a custom global fallback', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
    nextConfig: { experimental: { exposeRuntimeErrorsToHMR: true } },
  })

  beforeAll(async () => {
    // Prepare the special App Router entry before starting the dev compiler.
    // These tests cover error reporting, not live changes to compiler entries.
    await next.renameFile('app/global-error.bak', 'app/global-error.tsx')
    await next.start()
  })

  it('distinguishes custom global fallback from the default global fallback', async () => {
    const observer = await observe(next.url)
    try {
      const browser = await next.browser('/render')
      await browser.elementByCss('#throw').click()
      await waitForError(observer, '/render', 'render failed', 'custom-global')
      expect(await browser.elementByCss('#fallback').text()).toBe(
        'Custom global fallback'
      )
    } finally {
      observer.close()
    }
  })
})

describe('runtime-error-events with a throwing custom global fallback', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
    nextConfig: { experimental: { exposeRuntimeErrorsToHMR: true } },
  })

  beforeAll(async () => {
    await next.renameFile('app/global-error.bak', 'app/global-error.tsx')
    await next.patchFile('app/global-error.tsx', (original) =>
      original.replace(
        'return <html>',
        "throw new Error('global fallback failed'); return <html>"
      )
    )
    await next.start()
  })

  it('reports the default boundary when the custom global fallback itself throws', async () => {
    const observer = await observe(next.url)
    try {
      const browser = await next.browser('/render')
      await browser.elementByCss('#throw').click()
      await waitForError(
        observer,
        '/render',
        'global fallback failed',
        'default-global'
      )
      await retry(async () => {
        expect(
          await browser.elementByCss('html#__next_error__ h1').text()
        ).toBe('This page couldn’t load')
      })
    } finally {
      observer.close()
    }
  })
})

describe('runtime-error-events disabled by default', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('preserves overlay deduplication and MCP output without reporting runtime events', async () => {
    const observer = await observe(next.url)
    try {
      const browser = await next.browser('/reused')
      await browser.elementByCss('#log').click()
      await browser.elementByCss('#throw').click()
      expect(await browser.elementByCss('#fallback').text()).toBe('Caught')

      observer.socket.send(
        JSON.stringify({
          event: 'runtimeErrors',
          pathname: '/injected',
          errorState: {
            routerType: 'app',
            errors: [
              {
                id: 1,
                type: 'runtime',
                fatal: true,
                error: {
                  name: 'Error',
                  message: 'must not publish',
                  source: null,
                },
                frames: [],
              },
            ],
          },
        })
      )
      await new Promise<void>((resolve) => {
        observer.socket.once('pong', () => resolve())
        observer.socket.ping()
      })

      await retry(async () => {
        const response = await fetch(`${next.url}/_next/mcp`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json, text/event-stream',
          },
          body: JSON.stringify({
            jsonrpc: '2.0',
            id: 'flag-off',
            method: 'tools/call',
            params: { name: 'get_errors', arguments: {} },
          }),
        })
        const match = (await response.text()).match(/data: ({.*})/s)
        const errors = JSON.parse(JSON.parse(match![1]).result.content[0].text)
        const session = errors.sessionErrors.find(
          (entry: { url: string }) => entry.url === '/reused'
        )
        expect(session.runtimeErrors).toHaveLength(1)
        expect(session.runtimeErrors[0].message).toBe('reused error')
        expect(session.runtimeErrors[0]).not.toHaveProperty('fatal')
        expect(session.runtimeErrors[0]).not.toHaveProperty('boundary')
      })
      expect(observer.messages).toEqual([])
      const lateObserver = await observe(next.url)
      try {
        expect(lateObserver.messages).toEqual([])
      } finally {
        lateObserver.close()
      }
    } finally {
      observer.close()
    }
  })
})

describe('runtime-error-events private env', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    env: { __NEXT_EXPOSE_RUNTIME_ERRORS_TO_HMR: 'enabled' },
    nextConfig: { experimental: { exposeRuntimeErrorsToHMR: false } },
  })

  it('enables reporting when the experimental config is false', async () => {
    const observer = await observe(next.url)
    try {
      const browser = await next.browser('/events')
      await browser.elementByCss('#event').click()
      await waitForError(observer, '/events', 'event failed', undefined)
    } finally {
      observer.close()
    }
  })
})
