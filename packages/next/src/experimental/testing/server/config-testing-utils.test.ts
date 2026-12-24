import { unstable_getResponseFromNextConfig } from './config-testing-utils'
import { getRewrittenUrl, isRewrite } from './utils'

describe('config-testing-utils', () => {
  it('returns 200 for paths that do not match', async () => {
    const response = await unstable_getResponseFromNextConfig({
      url: '/test',
      nextConfig: {},
    })
    expect(response.status).toEqual(200)
  })

  describe('redirects', () => {
    it('handles redirect', async () => {
      const response = await unstable_getResponseFromNextConfig({
        url: 'https://nextjs.org/test',
        nextConfig: {
          async redirects() {
            return [
              { source: '/test', destination: '/test2', permanent: false },
            ]
          },
        },
      })
      expect(response.status).toEqual(307)
      expect(response.headers.get('location')).toEqual(
        'https://nextjs.org/test2'
      )
    })

    it('handles redirect with params', async () => {
      const response = await unstable_getResponseFromNextConfig({
        url: 'https://nextjs.org/test/foo',
        nextConfig: {
          async redirects() {
            return [
              {
                source: '/test/:slug',
                destination: '/test2/:slug',
                permanent: false,
              },
            ]
          },
        },
      })
      expect(response.status).toEqual(307)
      expect(response.headers.get('location')).toEqual(
        'https://nextjs.org/test2/foo'
      )
    })

    it('handles redirect with query params', async () => {
      const response = await unstable_getResponseFromNextConfig({
        url: 'https://nextjs.org/test/foo',
        nextConfig: {
          async redirects() {
            return [
              {
                source: '/test/:slug',
                destination: '/test2?slug=:slug',
                permanent: true,
              },
            ]
          },
        },
      })
      expect(response.status).toEqual(308)
      expect(response.headers.get('location')).toEqual(
        'https://nextjs.org/test2?slug=foo'
      )
    })

    it("ignores redirect that doesn't match has", async () => {
      const response = await unstable_getResponseFromNextConfig({
        url: 'https://nextjs.org/test/foo',
        nextConfig: {
          async redirects() {
            return [
              {
                source: '/test/:slug',
                destination: '/test2/:slug',
                permanent: false,
                has: [
                  {
                    type: 'header',
                    key: 'host',
                    value: 'othersite.com',
                  },
                ],
              },
            ]
          },
        },
      })
      expect(response.status).toEqual(200)
    })

    it('redirects with has and missing', async () => {
      const response = await unstable_getResponseFromNextConfig({
        url: 'https://nextjs.org/test/foo',
        nextConfig: {
          async redirects() {
            return [
              {
                source: '/test/:slug',
                destination: '/test2/:slug',
                permanent: false,
                has: [
                  {
                    type: 'host',
                    value: 'nextjs.org',
                  },
                ],
                missing: [
                  {
                    type: 'host',
                    value: 'othersite.com',
                  },
                ],
              },
            ]
          },
        },
      })
      expect(response.status).toEqual(307)
      expect(response.headers.get('location')).toEqual(
        'https://nextjs.org/test2/foo'
      )
    })

    it('handles redirect with params from has', async () => {
      const response = await unstable_getResponseFromNextConfig({
        url: 'https://nextjs.org/profile',
        cookies: { user: 'ada' },
        nextConfig: {
          async redirects() {
            return [
              {
                source: '/profile',
                destination: '/users/:user',
                permanent: false,
                has: [
                  {
                    type: 'cookie',
                    key: 'user',
                    value: '(?<user>.+)',
                  },
                ],
              },
            ]
          },
        },
      })
      expect(response.status).toEqual(307)
      expect(response.headers.get('location')).toEqual(
        'https://nextjs.org/users/ada'
      )
    })

    it('redirects take precedence over rewrites', async () => {
      const response = await unstable_getResponseFromNextConfig({
        url: 'https://nextjs.org/test/foo',
        nextConfig: {
          async redirects() {
            return [
              {
                source: '/test/:slug',
                destination: '/test2/:slug',
                permanent: false,
              },
            ]
          },
          async rewrites() {
            return [
              {
                source: '/test/:path*',
                destination: 'https://example.com/:path*',
              },
            ]
          },
        },
      })
      expect(response.status).toEqual(307)
      expect(response.headers.get('location')).toEqual(
        'https://nextjs.org/test2/foo'
      )
    })
  })

  describe('rewrites', () => {
    it('handles rewrite', async () => {
      const response = await unstable_getResponseFromNextConfig({
        url: 'https://nextjs.org/test/subpath',
        nextConfig: {
          async headers() {
            return [
              {
                source: '/test/:path+',
                headers: [
                  {
                    key: 'X-Custom-Header',
                    value: 'custom-value',
                  },
                ],
              },
            ]
          },
          async rewrites() {
            return [
              {
                source: '/test/:path*',
                destination: 'https://example.com/:path*',
              },
            ]
          },
        },
      })
      expect(isRewrite(response)).toEqual(true)
      expect(getRewrittenUrl(response)).toEqual('https://example.com/subpath')
      expect(response.headers.get('x-custom-header')).toEqual('custom-value')
    })

    it('handles rewrite with params from has', async () => {
      const response = await unstable_getResponseFromNextConfig({
        url: 'https://nextjs.org/docs/intro',
        headers: { 'x-locale': 'it' },
        nextConfig: {
          async rewrites() {
            return [
              {
                source: '/docs/:slug',
                destination: 'https://example.com/:locale/docs/:slug',
                has: [
                  {
                    type: 'header',
                    key: 'x-locale',
                    value: '(?<locale>en|it)',
                  },
                ],
              },
            ]
          },
        },
      })
      expect(isRewrite(response)).toEqual(true)
      expect(getRewrittenUrl(response)).toEqual(
        'https://example.com/it/docs/intro'
      )
    })

    it('beforeFiles rewrites take precedence over afterFiles and fallback', async () => {
      const response = await unstable_getResponseFromNextConfig({
        url: 'https://nextjs.org/test/subpath',
        nextConfig: {
          async rewrites() {
            return {
              beforeFiles: [
                {
                  source: '/test/:path*',
                  destination: 'https://example.com/:path*',
                },
              ],
              afterFiles: [
                {
                  source: '/test/:path*',
                  destination: 'https://wrong-example.com/:path*',
                },
              ],
              fallback: [
                {
                  source: '/test/:path*',
                  destination: 'https://wrong-example.com/:path*',
                },
              ],
            }
          },
        },
      })
      expect(isRewrite(response)).toEqual(true)
      expect(getRewrittenUrl(response)).toEqual('https://example.com/subpath')
    })
  })

  describe('headers', () => {
    it('simple match', async () => {
      const response = await unstable_getResponseFromNextConfig({
        url: 'https://nextjs.org/test/subpath',
        nextConfig: {
          async headers() {
            return [
              {
                source: '/test/:path+',
                headers: [
                  {
                    key: 'X-Custom-Header',
                    value: 'custom-value',
                  },
                ],
              },
            ]
          },
        },
      })
      expect(response.headers.get('x-custom-header')).toEqual('custom-value')
    })

    it('replaces path params in keys and values', async () => {
      const response = await unstable_getResponseFromNextConfig({
        url: 'https://nextjs.org/blog/first-post',
        nextConfig: {
          async headers() {
            return [
              {
                source: '/blog/:slug',
                headers: [
                  {
                    key: 'x-slug',
                    value: ':slug',
                  },
                  {
                    key: 'x-slug-:slug',
                    value: 'custom-value',
                  },
                ],
              },
            ]
          },
        },
      })
      expect(response.headers.get('x-slug')).toEqual('first-post')
      expect(response.headers.get('x-slug-first-post')).toEqual('custom-value')
    })

    it('replaces params from has in values', async () => {
      const response = await unstable_getResponseFromNextConfig({
        url: 'https://nextjs.org/test',
        headers: { 'x-authorized': 'yes' },
        nextConfig: {
          async headers() {
            return [
              {
                source: '/test',
                has: [
                  {
                    type: 'header',
                    key: 'x-authorized',
                    value: '(?<authorized>yes|true)',
                  },
                ],
                headers: [
                  {
                    key: 'x-another-header',
                    value: ':authorized',
                  },
                ],
              },
            ]
          },
        },
      })
      expect(response.headers.get('x-another-header')).toEqual('yes')
    })

    it('keeps literal colons in values when the rule has params', async () => {
      const response = await unstable_getResponseFromNextConfig({
        url: 'https://nextjs.org/test',
        headers: { 'x-authorized': 'yes' },
        nextConfig: {
          async headers() {
            return [
              {
                source: '/test',
                has: [
                  {
                    type: 'header',
                    key: 'x-authorized',
                    value: '(?<authorized>yes|true)',
                  },
                ],
                headers: [
                  {
                    key: 'x-another-header',
                    value: 'https://cdn.example.com/a',
                  },
                ],
              },
            ]
          },
        },
      })
      expect(response.headers.get('x-another-header')).toEqual(
        'https://cdn.example.com/a'
      )
    })
  })

  describe('function config', () => {
    it('resolves async function configs before matching routes', async () => {
      // Plugins like withSentry, withWorkflow, etc. wrap the config in an
      // async (phase, ctx) => config function. This should be resolved
      // transparently.
      const fnConfig = async (
        _phase: string,
        _ctx: { defaultConfig: object }
      ) => ({
        async rewrites() {
          return [{ source: '/old', destination: '/new' }]
        },
        async redirects() {
          return [
            { source: '/legacy', destination: '/modern', permanent: true },
          ]
        },
      })

      const rewriteResponse = await unstable_getResponseFromNextConfig({
        url: 'https://example.com/old',
        nextConfig: fnConfig,
      })
      expect(isRewrite(rewriteResponse)).toEqual(true)
      expect(getRewrittenUrl(rewriteResponse)).toEqual(
        'https://example.com/new'
      )

      const redirectResponse = await unstable_getResponseFromNextConfig({
        url: 'https://example.com/legacy',
        nextConfig: fnConfig,
      })
      expect(redirectResponse.status).toEqual(308)
      expect(redirectResponse.headers.get('location')).toEqual(
        'https://example.com/modern'
      )
    })
  })

  it('basePath', async () => {
    const response = await unstable_getResponseFromNextConfig({
      url: 'https://nextjs.org/test',
      nextConfig: {
        basePath: '/base-path',
        async headers() {
          return [
            {
              // When basePath is defined, basePath is automatically added to these expressions.
              source: '/:path+',
              headers: [
                {
                  key: 'X-Using-Base-Path',
                  value: '1',
                },
              ],
            },
            {
              source: '/:path+',
              headers: [
                {
                  key: 'X-Custom-Header',
                  value: '1',
                },
              ],
              basePath: false,
            },
          ]
        },
      },
    })
    expect(response.headers.get('x-custom-header')).toEqual('1')
    expect(response.headers.get('x-using-base-path')).toBeNull()
  })
})
