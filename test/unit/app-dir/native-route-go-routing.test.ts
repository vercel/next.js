import BaseServer from 'next/dist/server/base-server'
import { RouteKind } from 'next/dist/server/route-kind'
import { getResolveRoutes } from 'next/dist/server/lib/router-utils/resolve-routes'
import { getRouteMatcher } from 'next/dist/shared/lib/router/utils/route-matcher'
import { getNamedRouteRegex } from 'next/dist/shared/lib/router/utils/route-regex'

describe('native route go routing', () => {
  it('matches direct development requests against the current app manifest', () => {
    const server = Object.create(
      (BaseServer as unknown as { prototype: Record<string, unknown> })
        .prototype
    ) as {
      dev: boolean
      enabledDirectories: { pages: boolean; app: boolean }
      i18nProvider: undefined
      appPathsManifest: Record<string, string>
      appPathRoutes: Record<string, string[]>
      appNormalizers: {
        pathname: { normalize(page: string): string }
        bundlePath: { normalize(page: string): string }
        filename: { normalize(filename: string): string }
      }
      getAppPathsManifest(): Record<string, string>
      getPagesManifest(): undefined
    }

    Object.assign(server, {
      dev: true,
      enabledDirectories: { pages: false, app: true },
      i18nProvider: undefined,
      // Simulate a direct request arriving after a new route.go has been
      // emitted. The startup snapshot is stale, but the current manifest is not.
      appPathsManifest: {},
      appPathRoutes: {},
      appNormalizers: {
        pathname: {
          normalize(page: string) {
            return page.replace(/\/route$/, '')
          },
        },
        bundlePath: { normalize: (page: string) => page },
        filename: { normalize: (filename: string) => filename },
      },
      getAppPathsManifest() {
        return {
          '/api/health/route': 'app/api/health/route.native.json',
        }
      },
      getPagesManifest() {
        return undefined
      },
    })

    const match = (
      BaseServer as unknown as { prototype: Record<string, unknown> }
    ).prototype['getRouteMatch'].call(server, '/api/health')

    expect(match).toMatchObject({
      definition: {
        kind: RouteKind.APP_ROUTE_GO,
        pathname: '/api/health',
        page: '/api/health/route',
      },
      params: undefined,
    })
  })

  it('preserves explicit locale segments for dynamic route.go matching', async () => {
    const route = '/[lang]/users/[id]'
    const regex = getNamedRouteRegex(route, {
      prefixRouteKeys: true,
      includePrefix: true,
      includeSuffix: true,
    })
    const matcher = getRouteMatcher(regex)

    const getItem = jest.fn().mockImplementation(async (pathname: string) => {
      if (pathname === route) {
        return {
          type: 'appFile',
          itemPath: route,
        }
      }

      return null
    })

    const resolveRoutes = getResolveRoutes(
      {
        buildId: 'development',
        headers: [],
        onMatchHeaders: [],
        redirects: [],
        rewrites: { beforeFiles: [], afterFiles: [], fallback: [] },
        getMiddlewareMatchers() {
          return undefined
        },
        handleLocale(pathname: string) {
          return pathname.startsWith('/en/')
            ? { pathname: pathname.replace('/en', ''), detectedLocale: 'en' }
            : { pathname, detectedLocale: undefined }
        },
        getItem,
        getDynamicRoutes() {
          return [
            {
              page: route,
              kind: RouteKind.APP_ROUTE_GO,
              match: matcher,
              regex: regex.re.toString(),
              namedRegex: regex.namedRegex,
              routeKeys: regex.routeKeys,
            },
          ]
        },
      } as Parameters<typeof getResolveRoutes>[0],
      {
        basePath: '',
        i18n: {
          defaultLocale: 'en',
          locales: ['en', 'fr'],
          domains: [],
        },
        trailingSlash: false,
        skipProxyUrlNormalize: false,
        useFileSystemPublicRoutes: true,
        experimental: {},
      } as Parameters<typeof getResolveRoutes>[1],
      () => '',
      {
        dev: true,
        dir: process.cwd(),
        hostname: 'localhost',
        minimalMode: false,
        port: 3000,
      } as Parameters<typeof getResolveRoutes>[3],
      {} as Parameters<typeof getResolveRoutes>[4],
      {} as Parameters<typeof getResolveRoutes>[5]
    )

    const result = await resolveRoutes({
      req: {
        headers: {},
        socket: {},
        url: '/en/users/123',
      } as Parameters<typeof resolveRoutes>[0]['req'],
      res: {} as Parameters<typeof resolveRoutes>[0]['res'],
      isUpgradeReq: true,
      signal: new AbortController().signal,
    })

    expect(getItem).toHaveBeenCalledWith('/en/users/123', undefined, true)
    expect(getItem).toHaveBeenCalledWith(route, '/en/users/123', true)
    expect(result.matchedOutput).toMatchObject({
      itemPath: route,
      params: { lang: 'en', id: '123' },
      didMatchLocalePrefixedPath: true,
    })
  })
})
