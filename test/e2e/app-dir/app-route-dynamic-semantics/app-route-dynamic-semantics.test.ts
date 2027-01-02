import { nextTestSetup } from 'e2e-utils'

function getSetCookieHeaders(res: {
  headers: {
    getSetCookie?: () => string[]
    raw?: () => Record<string, string[]>
  }
}): string[] {
  if (typeof res.headers.getSetCookie === 'function') {
    return res.headers.getSetCookie()
  }
  return res.headers.raw?.()['set-cookie'] ?? []
}

describe('app-route-dynamic-semantics', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('serves dynamic routes with untouched cookies across cold and warm requests', async () => {
    for (const q of ['cold', 'warm-1', 'warm-2']) {
      const res = await next.fetch(`/api/untouched?q=${q}`, {
        headers: { 'x-req': `hdr-${q}`, cookie: 'session=abc' },
      })

      expect(res.status).toBe(200)
      expect(res.headers.get('x-custom')).toBe('untouched')
      expect(res.headers.get('x-nextjs-cache')).toBeNull()
      expect(getSetCookieHeaders(res)).toEqual([])
      expect(await res.json()).toEqual({
        header: `hdr-${q}`,
        query: q,
      })
    }
  })

  it('does not emit Set-Cookie when cookies() and draftMode() are only read', async () => {
    const res = await next.fetch('/api/read-only', {
      headers: { cookie: 'session=abc' },
    })

    expect(res.status).toBe(200)
    expect(getSetCookieHeaders(res)).toEqual([])
    expect(await res.json()).toEqual({
      session: 'abc',
      draftEnabled: false,
    })
  })

  it('merges mutated cookies() with NextResponse cookies taking precedence', async () => {
    const res = await next.fetch('/api/mutate-cookies', {
      method: 'POST',
      headers: { cookie: 'removed=old' },
    })

    expect(res.status).toBe(201)
    expect(res.headers.get('x-custom')).toBe('mutated')
    expect(await res.json()).toEqual({ ok: true })

    const setCookies = getSetCookieHeaders(res)
    expect(setCookies).toEqual(
      expect.arrayContaining([
        expect.stringContaining('token=from-store; Path=/api; HttpOnly'),
        expect.stringContaining('shared=from-response'),
        expect.stringContaining('only-res=yes'),
        expect.stringContaining(
          'removed=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT'
        ),
      ])
    )
    expect(setCookies.some((c) => c.includes('shared=from-store'))).toBe(false)
  })

  it('preserves mutated cookies on 204 null-body responses', async () => {
    const res = await next.fetch('/api/null-body', {
      method: 'DELETE',
    })

    expect(res.status).toBe(204)
    expect(await res.text()).toBe('')
    expect(getSetCookieHeaders(res)).toEqual(
      expect.arrayContaining([expect.stringContaining('ephemeral=;')])
    )
  })

  it('preserves mutated cookies and draftMode on redirect() and permanentRedirect()', async () => {
    const untouchedRes = await next.fetch('/api/redirect', {
      method: 'POST',
      redirect: 'manual',
    })
    expect(untouchedRes.status).toBe(307)
    expect(untouchedRes.headers.get('location')).toMatch(/\/target$/)
    expect(getSetCookieHeaders(untouchedRes)).toEqual([])

    const mutatedRes = await next.fetch('/api/redirect?mutate=1&draft=1', {
      method: 'POST',
      redirect: 'manual',
    })
    expect(mutatedRes.status).toBe(307)
    expect(mutatedRes.headers.get('location')).toMatch(/\/target$/)
    expect(getSetCookieHeaders(mutatedRes)).toEqual(
      expect.arrayContaining([
        expect.stringContaining('flash=done'),
        expect.stringContaining('__prerender_bypass='),
      ])
    )

    const permRes = await next.fetch('/api/redirect?mutate=1&perm=1', {
      method: 'POST',
      redirect: 'manual',
    })
    expect(permRes.status).toBe(308)
    expect(permRes.headers.get('location')).toMatch(/\/perm-target$/)
    expect(getSetCookieHeaders(permRes)).toEqual(
      expect.arrayContaining([expect.stringContaining('flash=done')])
    )
  })

  it('returns 500 when a non-ISR route handler throws through the direct response path', async () => {
    const res = await next.fetch('/api/error', {
      headers: { 'x-trigger': 'boom' },
    })
    expect(res.status).toBe(500)
  })

  it('serves top-level await route handlers across cold and repeated warm requests', async () => {
    for (const n of ['1', '2', '3']) {
      const res = await next.fetch(`/api/tla?n=${n}`)
      expect(res.status).toBe(200)
      expect(await res.json()).toEqual({ prefix: 'tla-ready', n })
    }
  })

  it('isolates concurrent interleaved requests across distinct dynamic routes', async () => {
    const results = await Promise.all(
      Array.from({ length: 12 }, async (_, idx) => {
        const route = idx % 2 === 0 ? 'a' : 'b'
        const shouldSet = idx % 3 === 0 ? '1' : '0'
        const res = await next.fetch(
          `/api/concurrent-${route}?q=val-${idx}&set=${shouldSet}`,
          {
            headers: { 'x-id': String(idx) },
          }
        )
        return {
          idx,
          route,
          shouldSet: shouldSet === '1',
          status: res.status,
          body: await res.json(),
          setCookies: getSetCookieHeaders(res),
        }
      })
    )

    for (const r of results) {
      expect(r.status).toBe(200)
      expect(r.body).toEqual({
        route: r.route,
        id: String(r.idx),
        q: `val-${r.idx}`,
      })
      if (r.shouldSet) {
        expect(r.setCookies).toEqual([
          expect.stringContaining(`${r.route}-${r.idx}=val-${r.idx}`),
        ])
      } else {
        expect(r.setCookies).toEqual([])
      }
    }
  })

  it('preserves cookies set by proxy even when the dynamic route handler does not touch cookies', async () => {
    const res = await next.fetch('/api/proxy-cookie', {
      headers: { 'x-req': 'via-proxy' },
    })

    expect(res.status).toBe(200)
    expect(await res.json()).toEqual({ header: 'via-proxy' })
    expect(getSetCookieHeaders(res)).toEqual(
      expect.arrayContaining([expect.stringContaining('mw-cookie=from-proxy')])
    )
  })
})
