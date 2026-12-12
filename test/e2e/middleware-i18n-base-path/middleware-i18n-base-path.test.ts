import { nextTestSetup } from 'e2e-utils'

describe('middleware-i18n-base-path', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    nextConfig: {
      basePath: '/home',
      i18n: {
        locales: ['en', 'fr', 'nl'],
        defaultLocale: 'en',
      },
    },
  })

  it.each([
    ['/home/en', 'en', '/', ''],
    ['/home/fr', 'fr', '/', ''],
    ['/home', 'en', '/', ''],
    ['/home/nl/test?foo=bar', 'nl', '/test', 'bar'],
    ['/home/test?foo=bar', 'en', '/test', 'bar'],
  ])('should parse nextUrl for %s', async (url, locale, pathname, query) => {
    const res = await next.fetch(url, { redirect: 'manual' })
    expect(res.status).toBe(200)
    expect(res.headers.get('req-url-basepath')).toBe('/home')
    expect(res.headers.get('req-url-locale')).toBe(locale)
    expect(res.headers.get('req-url-pathname')).toBe(pathname)
    expect(res.headers.get('req-url-query') || '').toBe(query)
    expect(await res.text()).toContain('hello world')
  })
})
