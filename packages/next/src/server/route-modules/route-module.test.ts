import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import type { IncomingMessage, ServerResponse } from 'node:http'

const mockEnsureInstrumentationRegistered = jest.fn(async () => {})
const mockEnsureInstrumentationRegisteredWithDeferredSpans = jest.fn(
  async () => undefined
)

jest.mock(
  '../lib/router-utils/instrumentation-globals.external.js',
  () => ({
    ensureInstrumentationRegistered: mockEnsureInstrumentationRegistered,
    ensureInstrumentationRegisteredWithDeferredSpans:
      mockEnsureInstrumentationRegisteredWithDeferredSpans,
  }),
  { virtual: true }
)

import { RouteModule } from './route-module'
import { RouteKind } from '../route-kind'
import type { AppRouteRouteDefinition } from '../route-definitions/app-route-route-definition'
import { getPrerenderManifestRoutePath } from '../../shared/lib/page-path/prerender-manifest-route-path'
import { isUnhandledRejectionListenerRegistered } from '../node-environment-extensions/process-error-handlers'

class TestRouteModule extends RouteModule<AppRouteRouteDefinition, unknown> {
  public handle(): Promise<Response> {
    return Promise.resolve(new Response('ok'))
  }
}

function createFixtureProject(srcPage: string) {
  const projectDir = fs.mkdtempSync(path.join(os.tmpdir(), 'next-route-mod-'))
  const distDir = '.next'
  const distRoot = path.join(projectDir, distDir)
  const serverDir = path.join(distRoot, 'server')

  fs.mkdirSync(serverDir, { recursive: true })
  fs.writeFileSync(path.join(distRoot, 'BUILD_ID'), 'test-build-id')
  fs.writeFileSync(
    path.join(distRoot, 'routes-manifest.json'),
    JSON.stringify({
      version: 3,
      caseSensitive: false,
      basePath: '',
      rewrites: { beforeFiles: [], afterFiles: [], fallback: [] },
      redirects: [],
      headers: [],
      dynamicRoutes: [],
      staticRoutes: [],
      dataRoutes: [],
    })
  )
  fs.writeFileSync(
    path.join(distRoot, 'required-server-files.json'),
    JSON.stringify({
      version: 1,
      config: {
        deploymentId: 'dpl_test',
        experimental: {},
      },
      appDir: projectDir,
      relativeAppDir: '',
      files: [],
      ignore: [],
    })
  )
  fs.writeFileSync(
    path.join(serverDir, 'preview-props.json'),
    JSON.stringify({
      previewModeId: 'preview-id-123',
      previewModeSigningKey: 'signing-key',
      previewModeEncryptionKey: 'encryption-key',
    })
  )

  const prerenderManifestPath = path.join(
    serverDir,
    getPrerenderManifestRoutePath('app', srcPage)
  )
  fs.mkdirSync(path.dirname(prerenderManifestPath), { recursive: true })
  fs.writeFileSync(
    prerenderManifestPath,
    JSON.stringify({
      version: 4,
      routes: {},
      dynamicRoutes: {},
      notFoundRoutes: [],
    })
  )

  return { projectDir, distDir }
}

function createMockReqRes(url: string, headers: Record<string, string> = {}) {
  const req = {
    url,
    method: 'GET',
    headers,
  } as unknown as IncomingMessage
  const resHeaders = new Map<string, number | string | readonly string[]>()
  const res = {
    statusCode: 200,
    setHeader(name: string, value: number | string | readonly string[]) {
      resHeaders.set(name.toLowerCase(), value)
      return this
    },
    getHeader(name: string) {
      return resHeaders.get(name.toLowerCase())
    },
  } as unknown as ServerResponse
  return { req, res }
}

describe('RouteModule.prepare optimizations', () => {
  const tempDirs: string[] = []

  afterEach(() => {
    jest.restoreAllMocks()
    for (const dir of tempDirs.splice(0)) {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('skips page-only manifests for APP_ROUTE and memoizes manifests + serverUtils in production', async () => {
    const srcPage = '/api/items/[id]/route'
    const { projectDir, distDir } = createFixtureProject(srcPage)
    tempDirs.push(projectDir)
    jest.spyOn(process, 'cwd').mockReturnValue(projectDir)

    const routeModule = new TestRouteModule({
      definition: {
        kind: RouteKind.APP_ROUTE,
        page: srcPage,
        pathname: '/api/items/[id]',
        filename: 'route.ts',
        bundlePath: 'app/api/items/[id]/route',
      },
      userland: {},
      distDir,
      relativeProjectDir: '',
    })

    // Note: fixture deliberately omits build-manifest.json and
    // next-font-manifest.json to prove APP_ROUTE skips loading them.
    const firstReq = createMockReqRes('/api/items/42?tab=details')
    const first = await routeModule.prepare(firstReq.req, firstReq.res, {
      srcPage,
    })

    expect(first).toBeDefined()
    expect(first!.buildId).toBe('test-build-id')
    expect(first!.params).toEqual({ id: '42' })
    expect(first!.resolvedPathname).toBe('/api/items/42')
    expect(first!.isDraftMode).toBe(false)
    expect(first!.previewData).toBe(false)

    // Remove manifests on disk after first request to verify production memoization.
    fs.rmSync(path.join(projectDir, distDir), { recursive: true, force: true })

    const secondReq = createMockReqRes('/api/items/99?tab=summary')
    const second = await routeModule.prepare(secondReq.req, secondReq.res, {
      srcPage,
    })

    expect(second).toBeDefined()
    expect(second!.buildId).toBe('test-build-id')
    expect(second!.params).toEqual({ id: '99' })
    expect(second!.resolvedPathname).toBe('/api/items/99')
    expect(second!.routesManifest).toBe(first!.routesManifest)
    expect(second!.isDraftMode).toBe(false)
    expect(mockEnsureInstrumentationRegistered).toHaveBeenCalledTimes(1)
  })

  it('still enables draft mode when the bypass cookie is present', async () => {
    const srcPage = '/api/draft/route'
    const { projectDir, distDir } = createFixtureProject(srcPage)
    tempDirs.push(projectDir)
    jest.spyOn(process, 'cwd').mockReturnValue(projectDir)

    const routeModule = new TestRouteModule({
      definition: {
        kind: RouteKind.APP_ROUTE,
        page: srcPage,
        pathname: '/api/draft',
        filename: 'route.ts',
        bundlePath: 'app/api/draft/route',
      },
      userland: {},
      distDir,
      relativeProjectDir: '',
    })

    const { req, res } = createMockReqRes('/api/draft', {
      cookie: '__prerender_bypass=preview-id-123',
    })
    const result = await routeModule.prepare(req, res, { srcPage })

    expect(result).toBeDefined()
    expect(result!.isDraftMode).toBe(true)
    expect(result!.previewData).toEqual({})
  })

  it('restores the unhandledRejection listener on warm production requests if removed externally', async () => {
    const srcPage = '/api/error-handlers/route'
    const { projectDir, distDir } = createFixtureProject(srcPage)
    tempDirs.push(projectDir)
    jest.spyOn(process, 'cwd').mockReturnValue(projectDir)

    const routeModule = new TestRouteModule({
      definition: {
        kind: RouteKind.APP_ROUTE,
        page: srcPage,
        pathname: '/api/error-handlers',
        filename: 'route.ts',
        bundlePath: 'app/api/error-handlers/route',
      },
      userland: {},
      distDir,
      relativeProjectDir: '',
    })

    const firstReq = createMockReqRes('/api/error-handlers')
    await routeModule.prepare(firstReq.req, firstReq.res, { srcPage })
    expect(isUnhandledRejectionListenerRegistered()).toBe(true)

    const listenerKey = Symbol.for('next.unhandledRejectionListener')
    const listener = (
      globalThis as typeof globalThis & {
        [key: symbol]: NodeJS.UnhandledRejectionListener | undefined
      }
    )[listenerKey]
    expect(listener).toBeDefined()

    process.removeListener('unhandledRejection', listener!)
    expect(isUnhandledRejectionListenerRegistered()).toBe(false)

    const secondReq = createMockReqRes('/api/error-handlers')
    await routeModule.prepare(secondReq.req, secondReq.res, { srcPage })
    expect(isUnhandledRejectionListenerRegistered()).toBe(true)
  })
})
