import { IncomingMessage, ServerResponse } from 'node:http'
import { Socket } from 'node:net'
import { PHASE_DEVELOPMENT_SERVER } from 'next/constants'
import BaseServer from 'next/dist/server/base-server'
import loadConfig from 'next/dist/server/config'
import type { NextConfigRuntime } from 'next/dist/server/config-shared'
import * as renderServer from 'next/dist/server/lib/render-server'
import { setupFsCheck } from 'next/dist/server/lib/router-utils/filesystem'
import { getResolveRoutes } from 'next/dist/server/lib/router-utils/resolve-routes'
import { AppNormalizers } from 'next/dist/server/normalizers/built/app'
import { RouteKind } from 'next/dist/server/route-kind'
import { getRouteMatcher } from 'next/dist/shared/lib/router/utils/route-matcher'
import { getNamedRouteRegex } from 'next/dist/shared/lib/router/utils/route-regex'

abstract class TestServer extends BaseServer {
  match(pathname: string) {
    return this.getRouteMatch(pathname)
  }
}

describe('native route go routing', () => {
  let config: NextConfigRuntime

  beforeAll(async () => {
    config = await loadConfig(PHASE_DEVELOPMENT_SERVER, __dirname, {
      customConfig: { experimental: { goRoutes: true } },
    })
  })

  it('matches direct development requests against the current handler manifest', () => {
    const getAppPathsManifest = jest.fn().mockReturnValue({})
    const server: TestServer = Object.assign(
      Object.create(TestServer.prototype),
      {
        dev: true,
        nextConfig: config,
        enabledDirectories: { pages: false, app: true },
        appPathsManifest: {},
        appPathRoutes: {},
        appNormalizers: new AppNormalizers(config.distDir),
        getAppPathsManifest,
      }
    )

    expect(server.match('/api/health')).toBeNull()

    getAppPathsManifest.mockReturnValue({
      '/api/health/route': 'app/api/health/route.native.json',
    })

    expect(server.match('/api/health')).toMatchObject({
      definition: {
        kind: RouteKind.APP_ROUTE_GO,
        pathname: '/api/health',
        page: '/api/health/route',
      },
    })
  })

  it('preserves explicit locale segments for dynamic route.go matching', async () => {
    const pathname = '/[lang]/users/[id]'
    const page = `${pathname}/route`
    const definition = {
      kind: RouteKind.APP_ROUTE_GO,
      pathname,
      page,
      bundlePath: `app${page}`,
      filename: `app${page}.go`,
    } as const
    const localeConfig: NextConfigRuntime = {
      ...config,
      i18n: { defaultLocale: 'en', locales: ['en', 'fr'] },
    }
    const fsChecker = await setupFsCheck({
      dir: __dirname,
      dev: true,
      config: localeConfig,
    })
    fsChecker.setRouteDefinitions('appFile', [definition])
    const regex = getNamedRouteRegex(pathname, {
      prefixRouteKeys: true,
      includePrefix: true,
      includeSuffix: true,
    })
    fsChecker.dynamicRoutes = [
      {
        page: pathname,
        kind: definition.kind,
        match: getRouteMatcher(regex),
        regex: regex.re.source,
        namedRegex: regex.namedRegex,
        routeKeys: regex.routeKeys,
      },
    ]

    const serverOptions = {
      dir: __dirname,
      dev: true,
      port: 3000,
      onDevServerCleanup: undefined,
    }
    const resolveRoutes = getResolveRoutes(
      fsChecker,
      localeConfig,
      () => '',
      serverOptions,
      renderServer,
      {
        ...serverOptions,
        experimentalTestProxy: false,
        experimentalHttpsServer: false,
        bundlerService: undefined,
        startServerSpan: undefined,
        distDir: config.distDir,
        experimentalFeatures: [],
        cacheComponents: false,
        devMemoryThresholdRestart: false,
      }
    )

    const req = new IncomingMessage(new Socket())
    req.url = '/en/users/123'
    const result = await resolveRoutes({
      req,
      res: new ServerResponse(req),
      isUpgradeReq: false,
      signal: new AbortController().signal,
    })

    expect(result.matchedOutput).toMatchObject({
      route: definition,
      params: { lang: 'en', id: '123' },
      didMatchLocalePrefixedPath: true,
    })
  })
})
