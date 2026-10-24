import type { IncomingMessage } from 'node:http'
import { getServerUtils } from './server-utils'

describe('getParamsFromRouteMatches', () => {
  it('should return nothing for a non-dynamic route', () => {
    const { getParamsFromRouteMatches } = getServerUtils({
      page: '/',
      basePath: '',
      rewrites: {},
      i18n: undefined,
      pageIsDynamic: false,
      caseSensitive: false,
    })

    const params = getParamsFromRouteMatches('nxtPslug=hello-world')
    expect(params).toEqual(null)
  })

  it('should return the params from the route matches', () => {
    const { getParamsFromRouteMatches } = getServerUtils({
      page: '/[slug]',
      basePath: '',
      rewrites: {},
      i18n: undefined,
      pageIsDynamic: true,
      caseSensitive: false,
    })

    const params = getParamsFromRouteMatches('nxtPslug=hello-world')
    expect(params).toEqual({ slug: 'hello-world' })
  })

  it('should handle optional params', () => {
    const { getParamsFromRouteMatches } = getServerUtils({
      page: '/[slug]/[[...optional]]',
      basePath: '',
      rewrites: {},
      i18n: undefined,
      pageIsDynamic: true,
      caseSensitive: false,
    })

    // Missing optional param
    let params = getParamsFromRouteMatches('nxtPslug=hello-world')
    expect(params).toEqual({ slug: 'hello-world' })

    // Providing optional param
    params = getParamsFromRouteMatches(
      'nxtPslug=hello-world&nxtPoptional=im-optional'
    )
    expect(params).toEqual({ slug: 'hello-world', optional: ['im-optional'] })
  })

  it('should handle rest params', () => {
    const { getParamsFromRouteMatches } = getServerUtils({
      page: '/[slug]/[...rest]',
      basePath: '',
      rewrites: {},
      i18n: undefined,
      pageIsDynamic: true,
      caseSensitive: false,
    })

    // Missing rest param
    let params = getParamsFromRouteMatches('nxtPslug=hello-world')
    expect(params).toEqual(null)

    // Providing rest param
    params = getParamsFromRouteMatches(
      'nxtPslug=hello-world&nxtPrest=im-the/rest'
    )
    expect(params).toEqual({ slug: 'hello-world', rest: ['im-the', 'rest'] })
  })
})

describe('normalizeDynamicRouteParams', () => {
  it('should reject encoded default placeholders for dynamic params', () => {
    const { normalizeDynamicRouteParams } = getServerUtils({
      page: '/[teamSlug]/[project]',
      basePath: '',
      rewrites: {},
      i18n: undefined,
      pageIsDynamic: true,
      caseSensitive: false,
    })

    const result = normalizeDynamicRouteParams(
      {
        teamSlug: '%5BteamSlug%5D',
        project: '%5Bproject%5D',
      },
      true
    )

    expect(result).toEqual({
      params: {},
      hasValidParams: false,
    })
  })

  it('should reject doubly encoded default placeholders for dynamic params', () => {
    const { normalizeDynamicRouteParams } = getServerUtils({
      page: '/[teamSlug]/[project]',
      basePath: '',
      rewrites: {},
      i18n: undefined,
      pageIsDynamic: true,
      caseSensitive: false,
    })

    const result = normalizeDynamicRouteParams(
      {
        teamSlug: '%255BteamSlug%255D',
        project: '%255Bproject%255D',
      },
      true
    )

    expect(result).toEqual({
      params: {},
      hasValidParams: false,
    })
  })

  it('should continue accepting regular dynamic values', () => {
    const { normalizeDynamicRouteParams } = getServerUtils({
      page: '/[teamSlug]/[project]',
      basePath: '',
      rewrites: {},
      i18n: undefined,
      pageIsDynamic: true,
      caseSensitive: false,
    })

    const result = normalizeDynamicRouteParams(
      {
        teamSlug: 'vercel',
        project: 'nextjs',
      },
      true
    )

    expect(result).toEqual({
      params: {
        teamSlug: 'vercel',
        project: 'nextjs',
      },
      hasValidParams: true,
    })
  })

  it('should not decode matched params beyond the route matcher decode', () => {
    const { normalizeDynamicRouteParams } = getServerUtils({
      page: '/[teamSlug]/[project]',
      basePath: '',
      rewrites: {},
      i18n: undefined,
      pageIsDynamic: true,
      caseSensitive: false,
    })

    const result = normalizeDynamicRouteParams(
      {
        teamSlug: 'acme',
        project: '%23hash',
      },
      true
    )

    expect(result).toEqual({
      params: {
        teamSlug: 'acme',
        project: '%23hash',
      },
      hasValidParams: true,
    })
  })

  it('should not reject non-placeholder values that only contain decoded placeholder text', () => {
    const { normalizeDynamicRouteParams } = getServerUtils({
      page: '/[teamSlug]/[project]',
      basePath: '',
      rewrites: {},
      i18n: undefined,
      pageIsDynamic: true,
      caseSensitive: false,
    })

    const result = normalizeDynamicRouteParams(
      {
        teamSlug: 'acme',
        project: '%5Bproject%5D-suffix',
      },
      true
    )

    expect(result).toEqual({
      params: {
        teamSlug: 'acme',
        project: '%5Bproject%5D-suffix',
      },
      hasValidParams: true,
    })
  })

  it('should split catch-all string params on slashes', () => {
    const { normalizeDynamicRouteParams } = getServerUtils({
      page: '/[...slug]',
      basePath: '',
      rewrites: {},
      i18n: undefined,
      pageIsDynamic: true,
      caseSensitive: false,
    })

    const result = normalizeDynamicRouteParams({ slug: 'a/b/c' }, true)
    expect(result).toEqual({
      params: { slug: ['a', 'b', 'c'] },
      hasValidParams: true,
    })
  })

  it('should preserve literal slashes in catch-all array params', () => {
    const { normalizeDynamicRouteParams } = getServerUtils({
      page: '/[...slug]',
      basePath: '',
      rewrites: {},
      i18n: undefined,
      pageIsDynamic: true,
      caseSensitive: false,
    })

    const result = normalizeDynamicRouteParams({ slug: ['a/b', 'c'] }, true)
    expect(result).toEqual({
      params: { slug: ['a/b', 'c'] },
      hasValidParams: true,
    })
  })
})

describe('normalizeCdnUrl', () => {
  it('escapes bracket placeholders in query values so interpolateDynamicPath does not rewrite them', () => {
    const utils = getServerUtils({
      page: '/items/[id]',
      basePath: '',
      rewrites: {},
      i18n: undefined,
      pageIsDynamic: true,
      caseSensitive: false,
    })

    const req1 = { url: '/items/123?search=[id]' } as IncomingMessage
    utils.normalizeCdnUrl(req1, [])
    expect(req1.url).toBe('/items/123?search=%5Bid%5D')
    expect(utils.interpolateDynamicPath(req1.url!, { id: '123' })).toBe(
      '/items/123?search=%5Bid%5D'
    )

    const req2 = {
      url: '/items/123?nxtPid=123&search=[id]',
    } as IncomingMessage
    utils.normalizeCdnUrl(req2, [])
    expect(req2.url).toBe('/items/123?search=%5Bid%5D')
    expect(utils.interpolateDynamicPath(req2.url!, { id: '123' })).toBe(
      '/items/123?search=%5Bid%5D'
    )
  })

  it('strips internal CDN params on the fast path while preserving clean query params', () => {
    const utils = getServerUtils({
      page: '/items/[id]',
      basePath: '',
      rewrites: {},
      i18n: undefined,
      pageIsDynamic: true,
      caseSensitive: false,
    })

    const req1 = { url: '/items/123?nxtPid=123' } as IncomingMessage
    utils.normalizeCdnUrl(req1, [])
    expect(req1.url).toBe('/items/123')

    const req2 = {
      url: '/items/123?foo=bar&nxtPid=123&baz=1',
    } as IncomingMessage
    utils.normalizeCdnUrl(req2, [])
    expect(req2.url).toBe('/items/123?foo=bar&baz=1')

    const reqWithHash = {
      url: '/items/123?nxtPid=123#details',
    } as IncomingMessage
    utils.normalizeCdnUrl(reqWithHash, [])
    expect(reqWithHash.url).toBe('/items/123#details')
  })
})

describe('normalizeQueryParams', () => {
  it('preserves source values when prefixed query keys overlap', () => {
    const utils = getServerUtils({
      page: '/items/[id]',
      basePath: '',
      rewrites: {},
      i18n: undefined,
      pageIsDynamic: true,
      caseSensitive: false,
    })

    const query: Record<string, string | string[] | undefined> = {
      nxtPnxtPid: 'search',
      nxtPid: 'actual',
    }
    const routeParamKeys = new Set<string>()
    utils.normalizeQueryParams(query, routeParamKeys)
    expect(query).toEqual({ id: 'actual' })
  })
})

describe('handleRewrites', () => {
  it('returns an isolated shallow copy without mutating parsedUrl when rewrites are empty', () => {
    const { handleRewrites } = getServerUtils({
      page: '/api/[id]',
      basePath: '',
      rewrites: { beforeFiles: [], afterFiles: [], fallback: [] },
      i18n: undefined,
      pageIsDynamic: true,
      caseSensitive: false,
    })

    const parsedUrl = {
      auth: null,
      hash: null,
      host: null,
      hostname: null,
      href: '/api/123?foo=bar',
      path: '/api/123?foo=bar',
      pathname: '/api/123',
      port: null,
      protocol: null,
      query: { foo: 'bar' },
      search: '?foo=bar',
      slashes: null,
    }

    const { rewriteParams, rewrittenParsedUrl } = handleRewrites(
      { headers: {} } as Parameters<typeof handleRewrites>[0],
      parsedUrl
    )

    expect(rewriteParams).toEqual({})
    expect(rewrittenParsedUrl.pathname).toBe('/api/123')
    expect(rewrittenParsedUrl.query).toEqual({ foo: 'bar' })
    expect(rewrittenParsedUrl).not.toBe(parsedUrl)
    expect(rewrittenParsedUrl.query).not.toBe(parsedUrl.query)

    rewrittenParsedUrl.pathname = '/mutated'
    rewrittenParsedUrl.query.foo = 'changed'
    expect(parsedUrl.pathname).toBe('/api/123')
    expect(parsedUrl.query).toEqual({ foo: 'bar' })
  })

  it('reuses cached rewrite matchers across requests', () => {
    const { handleRewrites } = getServerUtils({
      page: '/dest/[slug]',
      basePath: '',
      rewrites: {
        beforeFiles: [
          {
            source: '/src/:slug',
            destination: '/dest/:slug',
          },
        ],
        afterFiles: [],
        fallback: [],
      },
      i18n: undefined,
      pageIsDynamic: true,
      caseSensitive: false,
    })

    const req = { headers: {} } as Parameters<typeof handleRewrites>[0]
    const makeUrl = (pathname: string) => ({
      auth: null,
      hash: null,
      host: null,
      hostname: null,
      href: pathname,
      path: pathname,
      pathname,
      port: null,
      protocol: null,
      query: {},
      search: null,
      slashes: null,
    })
    const first = handleRewrites(req, makeUrl('/src/alpha'))
    const second = handleRewrites(req, makeUrl('/src/beta'))

    expect(first.rewriteParams).toEqual({ slug: 'alpha' })
    expect(first.rewrittenParsedUrl.pathname).toBe('/dest/alpha')
    expect(second.rewriteParams).toEqual({ slug: 'beta' })
    expect(second.rewrittenParsedUrl.pathname).toBe('/dest/beta')
  })
})

describe('interpolateDynamicPath', () => {
  it('should interpolate catch-all string params preserving slash delimiters', () => {
    const { interpolateDynamicPath } = getServerUtils({
      page: '/[...slug]',
      basePath: '',
      rewrites: {},
      i18n: undefined,
      pageIsDynamic: true,
      caseSensitive: false,
    })

    const result = interpolateDynamicPath('/[...slug]', {
      slug: 'a/b/c',
    })
    expect(result).toEqual('/a/b/c')
  })

  it('should interpolate catch-all array params', () => {
    const { interpolateDynamicPath } = getServerUtils({
      page: '/[...slug]',
      basePath: '',
      rewrites: {},
      i18n: undefined,
      pageIsDynamic: true,
      caseSensitive: false,
    })

    const result = interpolateDynamicPath('/[...slug]', {
      slug: ['a', 'b', 'c'],
    })
    expect(result).toEqual('/a/b/c')
  })

  it('should preserve encoded slashes in catch-all array params', () => {
    const { interpolateDynamicPath } = getServerUtils({
      page: '/[...slug]',
      basePath: '',
      rewrites: {},
      i18n: undefined,
      pageIsDynamic: true,
      caseSensitive: false,
    })

    const result = interpolateDynamicPath('/[...slug]', {
      slug: ['a/b', 'c'],
    })
    expect(result).toEqual('/a%2Fb/c')
  })

  it('should encode special characters per segment in catch-all routes', () => {
    const { interpolateDynamicPath } = getServerUtils({
      page: '/[...slug]',
      basePath: '',
      rewrites: {},
      i18n: undefined,
      pageIsDynamic: true,
      caseSensitive: false,
    })

    const result = interpolateDynamicPath('/[...slug]', {
      slug: 'a b/c',
    })
    expect(result).toEqual('/a%20b/c')
  })

  it('should interpolate optional catch-all params with string values', () => {
    const { interpolateDynamicPath } = getServerUtils({
      page: '/docs/[[...slug]]',
      basePath: '',
      rewrites: {},
      i18n: undefined,
      pageIsDynamic: true,
      caseSensitive: false,
    })

    const result = interpolateDynamicPath('/docs/[[...slug]]', {
      slug: 'getting-started/installation',
    })
    expect(result).toEqual('/docs/getting-started/installation')
  })

  it('should encode slash in single dynamic param route', () => {
    const { interpolateDynamicPath } = getServerUtils({
      page: '/posts/[id]',
      basePath: '',
      rewrites: {},
      i18n: undefined,
      pageIsDynamic: true,
      caseSensitive: false,
    })

    const result = interpolateDynamicPath('/posts/[id]', {
      id: 'hello/world',
    })
    expect(result).toEqual('/posts/hello%2Fworld')
  })
})
