import { nextTestSetup } from 'e2e-utils'

describe('cache-components-caught-prerender-errors', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  function getLoggedErrors(label: string) {
    return next.cliOutput
      .split('\n')
      .filter((line) => line.includes(`[${label}]`))
  }

  // Route Handlers are only prerendered during a build.
  // @force-gate !dev
  describe('build logs', () => {
    it('explains a caught request API rejection', () => {
      const logs = getLoggedErrors('cookies-logged')

      expect(logs).not.toBeEmpty()
      for (const log of logs) {
        expect(log).toContain(
          'During prerendering, `cookies()` rejects when the prerender is complete.'
        )
        expect(log).toContain('HANGING_PROMISE_REJECTION')
        expect(log).toContain('/api/cookies-logged')
        expect(log).toContain('`try/catch`')
        expect(log).toContain('`unstable_rethrow(error)`')
      }
    })

    it('explains a caught synchronous request data error', () => {
      const logs = getLoggedErrors('url-logged')

      expect(logs).not.toBeEmpty()
      for (const log of logs) {
        expect(log).toContain(
          'Route /api/url-logged needs to bail out of prerendering at this point because it used request.url.'
        )
        expect(log).toContain('NEXT_PRERENDER_INTERRUPTED')
        expect(log).toContain('`try/catch`')
        expect(log).toContain('`unstable_rethrow(error)`')
      }
    })

    it('does not log errors that are uncaught or rethrown', () => {
      expect(getLoggedErrors('cookies-rethrown')).toEqual([])

      // Next.js must not report these routes either. The build output also lists
      // every route, so only look at lines that contain a prerender error.
      const prerenderErrors = next.cliOutput
        .split('\n')
        .filter((line) =>
          /During prerendering|HANGING_PROMISE_REJECTION/.test(line)
        )
        .join('\n')
      expect(prerenderErrors).toContain('/api/cookies-logged')
      expect(prerenderErrors).not.toContain('/api/cookies-uncaught')
      expect(prerenderErrors).not.toContain('/api/cookies-rethrown')
    })

    it('still logs application errors after unstable_rethrow', () => {
      const logs = getLoggedErrors('application-error')

      expect(logs).not.toBeEmpty()
      for (const log of logs) {
        expect(log).toContain('application failure')
        expect(log).not.toContain('unstable_rethrow')
      }
    })
  })

  it.each(['cookies-logged', 'cookies-uncaught', 'cookies-rethrown'])(
    'reads cookies at request time in %s',
    async (route) => {
      const res = await next.fetch(`/api/${route}`, {
        headers: { cookie: 'session=abc' },
      })

      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ session: 'abc' })
    }
  )

  it('reads the request URL at request time', async () => {
    const res = await next.fetch('/api/url-logged?q=hello')

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ query: 'hello' })
  })
})
