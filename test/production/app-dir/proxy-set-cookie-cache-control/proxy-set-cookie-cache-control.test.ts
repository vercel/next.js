import { nextTestSetup } from 'e2e-utils'

const PRIVATE_CACHE_CONTROL =
  'private, no-cache, no-store, max-age=0, must-revalidate'

describe('proxy-set-cookie-cache-control', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  describe.each([
    { name: 'static page', path: '/', sharedMaxAge: 31536000 },
    { name: 'ISR page', path: '/isr', sharedMaxAge: 60 },
    { name: 'static route handler', path: '/route', sharedMaxAge: 31536000 },
    {
      name: 'Pages Router ISR page',
      path: '/pages-router/isr',
      sharedMaxAge: 60,
    },
  ])('$name', ({ path, sharedMaxAge }) => {
    it('does not let shared caches store a response that sets a cookie', async () => {
      const res = await next.fetch(`${path}?set-cookie`)

      expect(res.status).toBe(200)
      expect(res.headers.get('set-cookie')).toContain('session=user-a')
      expect(res.headers.get('cache-control')).toBe(PRIVATE_CACHE_CONTROL)
    })

    it('stays cacheable for requests that do not set a cookie', async () => {
      // Another request setting a cookie must not affect this response.
      await next.fetch(`${path}?set-cookie`)
      const res = await next.fetch(path)

      expect(res.status).toBe(200)
      expect(res.headers.get('set-cookie')).toBeNull()
      expect(res.headers.get('x-nextjs-cache')).toBe('HIT')
      expect(res.headers.get('cache-control')).toMatch(
        new RegExp(`^s-maxage=${sharedMaxAge}(,|$)`)
      )
    })

    it('keeps a Cache-Control header set by the proxy', async () => {
      const res = await next.fetch(
        `${path}?set-cookie&cache-control=${encodeURIComponent('public, s-maxage=10')}`
      )

      expect(res.headers.get('set-cookie')).toContain('session=user-a')
      expect(res.headers.get('cache-control')).toBe('public, s-maxage=10')
    })
  })

  it('does not let shared caches store a cookie set in next.config', async () => {
    const res = await next.fetch('/?config-cookie=1')

    expect(res.headers.get('set-cookie')).toBe('session=user-a')
    expect(res.headers.get('cache-control')).toBe(PRIVATE_CACHE_CONTROL)
  })
})
