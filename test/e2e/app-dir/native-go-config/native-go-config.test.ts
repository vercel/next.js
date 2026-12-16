import { nextTestSetup } from 'e2e-utils'
import { join } from 'path'
import { fetchViaRawHttp, gate } from 'next-test-utils'

// Vercel provisions Go only when the adapter is enabled.
// @force-gate turbopack && (!vercel || adapter)
describe('static Go config', () => {
  const { next, isNextStart } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })
  beforeAll(async () => {
    await next.start()
  })

  it('applies proxy matchers while serving a Go route', async () => {
    const response = await next.fetch('/configured')
    expect(await response.text()).toBe('configured route')
    expect(response.headers.get('x-static-go-config')).toBe('matched')
    expect((await next.fetch('/')).headers.get('x-static-go-config')).toBeNull()
  })

  it('applies has and missing conditions', async () => {
    expect(
      (await next.fetch('/conditional')).headers.get('x-static-go-config')
    ).toBeNull()
    expect(
      (
        await next.fetch('/conditional', {
          headers: { 'x-config-match': 'yes' },
        })
      ).headers.get('x-static-go-config')
    ).toBe('matched')
    expect(
      (await next.fetch('/missing')).headers.get('x-static-go-config')
    ).toBe('matched')
    expect(
      (
        await next.fetch('/missing', { headers: { cookie: 'skip=yes' } })
      ).headers.get('x-static-go-config')
    ).toBeNull()
  })

  for (const kind of ['has', 'missing']) {
    // The hosting platform evaluates Proxy matchers in deploy mode, so this
    // case only runs against the Next.js server.
    // @gate !vercel
    it(`tests every value of a repeated query key for a ${kind} condition`, async () => {
      for (const query of [
        'resource=private',
        'resource=private&resource=public',
        'resource=public&resource=private',
      ]) {
        const response = await next.fetch(`/query/${kind}?${query}`)
        expect(response.status).toBe(403)
        expect(await response.text()).not.toContain('private')
      }
      for (const [query, values] of [
        ['resource=public', 'public'],
        ['resource=public&resource=public', 'public,public'],
      ]) {
        const response = await next.fetch(`/query/${kind}?${query}`)
        expect(response.status).toBe(200)
        expect(await response.text()).toBe(values)
      }
    })
  }

  it.each(['byte', 'rune', 'uintptr'])(
    'accepts MaxDuration declared as %s',
    async (type) => {
      const response = await next.fetch(`/typed-${type}`)
      expect(response.status).toBe(200)
      expect(await response.text()).toBe(`typed ${type}`)
      if (isNextStart) {
        const manifest = await next.readJSON(
          '.next/server/functions-config-manifest.json'
        )
        expect(manifest.functions[`/typed-${type}`]).toEqual({
          maxDuration: 30,
        })
      }
    }
  )

  it('validates conditional alternatives after an unconditional match', async () => {
    const response = await fetchViaRawHttp(next.url, '/configured', {
      headers: { 'x-resource': ['private', 'public'] },
    })
    expect(response.status).toBe(400)
    const valid = await next.fetch('/configured', {
      headers: { 'x-resource': 'public' },
    })
    expect(valid.headers.get('x-static-go-config')).toBe('matched')
  })

  it('keeps header conditions aligned with repeated Go request fields', async () => {
    const protectedResponse = await fetchViaRawHttp(next.url, '/headers/has', {
      headers: { 'x-resource': 'private' },
    })
    expect(protectedResponse.status).toBe(403)
    for (const headers of [
      { 'x-resource': ['private', 'public'] },
      { 'x-resource': ['public', 'private'] },
      { 'X-Resource': ['private', 'public', 'other'] },
      { 'set-cookie': ['private', 'public'] },
    ]) {
      const response = await fetchViaRawHttp(next.url, '/headers/has', {
        headers,
      })
      expect(response.status).toBe(400)
      expect(await response.text()).not.toContain('secret')
    }
    for (const value of ['public', 'private, public']) {
      const response = await fetchViaRawHttp(next.url, '/headers/has', {
        headers: { 'x-resource': value },
      })
      expect(response.status).toBe(200)
      expect(await response.text()).toBe('public')
    }
  })

  it('applies missing header conditions before Go routes', async () => {
    expect((await next.fetch('/headers/missing')).status).toBe(403)
    const response = await fetchViaRawHttp(next.url, '/headers/missing', {
      headers: { 'x-resource': 'public' },
    })
    expect(response.status).toBe(200)
    expect(await response.text()).toBe('public')
  })

  it('keeps protected JavaScript responses private when headers repeat', async () => {
    const isVercel = await gate('vercel')
    for (const headers of [
      { 'x-resource': ['private', 'public'] },
      { 'x-resource': ['public', 'private'] },
    ]) {
      const response = await fetchViaRawHttp(next.url, '/headers/javascript', {
        headers,
      })
      const body = await response.text()
      // A Vercel deployment can reach the handler without a 400 from the
      // matcher. In that case the handler must return only public content.
      if (isVercel && response.status === 200) {
        expect(body).toBe('public')
      } else {
        expect(response.status).toBe(400)
        expect(body).not.toContain('secret')
      }
    }
    for (const headers of [
      { 'x-resource': 'private' },
      { cookie: 'resource=private' },
    ]) {
      const response = await fetchViaRawHttp(next.url, '/headers/javascript', {
        headers,
      })
      expect(response.status).toBe(403)
    }
    expect(await (await next.fetch('/headers/javascript')).text()).toBe(
      'public'
    )
  })

  it('rejects repeated condition cookie names before JavaScript routes', async () => {
    for (const pathname of ['/headers/javascript', '/headers/cookie-missing']) {
      for (const cookie of [
        'resource=public; resource=private',
        'resource=private; resource=public',
      ]) {
        const response = await next.fetch(pathname, { headers: { cookie } })
        expect(response.status).toBe(400)
        expect(await response.text()).not.toContain('secret')
      }
    }
  })

  // Hosted ingress strips the hop-by-hop Connection header before Next.js can
  // check the nominated fields.
  // @force-gate !deploy
  describe('Connection-nominated header conditions', () => {
    it('rejects them before Go routes', async () => {
      for (const headers of [
        { connection: 'x-resource', 'x-resource': 'public' },
        { connection: 'keep-alive, X-Resource', 'x-resource': 'public' },
      ]) {
        const response = await fetchViaRawHttp(next.url, '/headers/missing', {
          headers,
        })
        expect(response.status).toBe(400)
        expect(await response.text()).not.toContain('secret')
      }
    })

    it('rejects them before JavaScript routes', async () => {
      for (const headers of [
        { connection: 'x-resource', 'x-resource': 'private' },
        { connection: 'keep-alive, X-Resource', 'x-resource': 'private' },
        { connection: 'cookie', cookie: 'resource=private' },
      ]) {
        const response = await fetchViaRawHttp(
          next.url,
          '/headers/javascript',
          {
            headers,
          }
        )
        expect(response.status).toBe(400)
        expect(await response.text()).not.toContain('secret')
      }
    })
  })

  if (isNextStart) {
    it('emits route duration and proxy matchers into manifests and adapter output', async () => {
      const manifest = await next.readJSON(
        '.next/server/functions-config-manifest.json'
      )
      expect(manifest.functions['/configured']).toEqual({ maxDuration: 17 })
      // Like proxy.ts, a Go proxy only configures matchers.
      expect(manifest.functions['/_middleware']).not.toHaveProperty(
        'maxDuration'
      )
      expect(manifest.functions['/_middleware']).not.toHaveProperty('regions')
      expect(manifest.functions['/_middleware']).toMatchObject({
        matchers: expect.arrayContaining([
          expect.objectContaining({ originalSource: '/configured' }),
        ]),
      })
      await next.stop()
      const config = await next.readFile('next.config.ts')
      await next.patchFile(
        'next.config.ts',
        config.replace(
          'experimental:',
          `adapterPath: ${JSON.stringify(join(next.testDir, 'capture-adapter.mjs'))}, experimental:`
        )
      )
      try {
        await next.build()
        const output = await next.readJSON('go-config-output.json')
        expect(output.middleware).toMatchObject({
          runtime: 'go',
          config: {
            matchers: expect.arrayContaining([
              expect.objectContaining({ source: '/configured' }),
            ]),
          },
        })
        expect(
          output.routes.find(
            (route: { pathname: string }) => route.pathname === '/configured'
          )
        ).toMatchObject({
          runtime: 'go',
          config: { maxDuration: 17 },
        })
        for (const type of ['byte', 'rune', 'uintptr']) {
          expect(
            output.routes.find(
              (route: { pathname: string }) =>
                route.pathname === `/typed-${type}`
            )
          ).toMatchObject({
            runtime: 'go',
            config: { maxDuration: 30 },
          })
        }
      } finally {
        await next.patchFile('next.config.ts', config)
      }
    })
  }
})
