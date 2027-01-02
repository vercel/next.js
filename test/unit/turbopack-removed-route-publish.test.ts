// Regression tests for routes deleted while an in-flight Turbopack dev compile
// is awaiting writeToDisk(), subscribeToClientHmrChanges(), or manifest loads.
// Triggering this race deterministically in a full e2e dev-server test requires
// holding server compilation mid-writeToDisk() with uncommitted pause points,
// so this suite drives createHotReloaderTurbopack and handleRouteType directly
// with deferred writes instead.
import { mkdtempSync, rmSync } from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'
import { EventEmitter } from 'events'
// Exercise source at runtime without importing Next's entire source type graph
// into the root test tsconfig. Core source is checked by Next's own types task.
import type {
  Endpoint,
  Issue,
  Route,
  TurbopackResult,
  WrittenEndpoint,
} from '../../packages/next/dist/build/swc/types'
import { getEntryKey } from '../../packages/next/dist/shared/lib/turbopack/entry-key'

const { PageNotFoundError } = jest.requireActual(
  '../../packages/next/src/shared/lib/utils'
)

type Deferred<T> = {
  promise: Promise<T>
  resolve: (value: T) => void
  reject: (error: unknown) => void
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void
  let reject!: (error: unknown) => void
  const promise = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

const CANCEL = Symbol('cancel')

function createStream<T>() {
  const buffer: T[] = []
  let waiting:
    | { resolve: (value: T) => void; reject: (error: unknown) => void }
    | undefined
  let canceled = false

  function waitNext() {
    return new Promise<T>((resolve, reject) => {
      waiting = { resolve, reject }
    })
  }

  async function* createIterator() {
    try {
      while (!canceled) {
        if (buffer.length > 0) {
          yield buffer.shift()!
        } else {
          yield waitNext()
        }
      }
    } catch (e) {
      if (e === CANCEL) return
      throw e
    }
  }

  const iterator = createIterator()
  iterator.return = async () => {
    canceled = true
    if (waiting) {
      const current = waiting
      waiting = undefined
      current.reject(CANCEL)
    }
    return { value: undefined, done: true } as IteratorReturnResult<never>
  }

  return {
    iterator,
    emit(value: T) {
      if (waiting) {
        const current = waiting
        waiting = undefined
        current.resolve(value)
      } else {
        buffer.push(value)
      }
    },
    finish() {
      canceled = true
      if (waiting) {
        const current = waiting
        waiting = undefined
        current.reject(CANCEL)
      }
    },
  }
}

function createErrorIssue(message: string): Issue {
  return {
    severity: 'error',
    stage: 'resolve',
    filePath: 'app/p/page.tsx',
    title: { type: 'text', value: message },
    description: { type: 'text', value: message },
    detail: undefined,
    source: undefined,
    documentationLink: '',
    importTraces: [],
  }
}

function createWrittenEndpoint(
  issues: Issue[] = []
): TurbopackResult<WrittenEndpoint> {
  return {
    value: {
      type: 'nodejs',
      entryPath: 'page.js',
      serverHmrEntryPaths: [],
      clientPaths: [],
      serverPaths: [],
      config: {},
    },
    issues,
  }
}

function createEndpoint(
  writeResult: Promise<TurbopackResult<WrittenEndpoint>> = Promise.resolve(
    createWrittenEndpoint()
  )
) {
  return {
    writeToDisk: jest.fn().mockReturnValue(writeResult),
    serverChanged: jest.fn().mockResolvedValue(createStream().iterator),
    clientChanged: jest.fn().mockResolvedValue(createStream().iterator),
    lazyChanged: jest.fn().mockResolvedValue(createStream().iterator),
  } satisfies Endpoint
}

type RawEntrypointsPayload = {
  routes: Map<string, Route>
  pagesDocumentEndpoint: Endpoint | undefined
  pagesAppEndpoint: Endpoint | undefined
  pagesErrorEndpoint: Endpoint | undefined
  middleware: { endpoint: Endpoint; isProxy: boolean } | undefined
  instrumentation: { nodeJs: Endpoint; edge: Endpoint } | undefined
}

function createEntrypoints(
  routes: Map<string, Route> = new Map()
): TurbopackResult<RawEntrypointsPayload> {
  return {
    value: {
      routes,
      pagesDocumentEndpoint: undefined,
      pagesAppEndpoint: undefined,
      pagesErrorEndpoint: undefined,
      middleware: undefined,
      instrumentation: undefined,
    },
    issues: [],
  }
}

class FakeWebSocket extends EventEmitter {
  readyState = 1
  send() {}
  addEventListener(event: string, listener: (...args: unknown[]) => void) {
    this.on(event, listener)
  }
  terminate() {
    this.emit('close')
  }
}

let currentCreateProject: jest.Mock

jest.mock('next/dist/compiled/ws', () => {
  class FakeWebSocketServer {
    handleUpgrade(
      _req: unknown,
      _socket: unknown,
      _head: unknown,
      cb: (client: FakeWebSocket) => void
    ) {
      cb(new FakeWebSocket())
    }
  }
  return {
    __esModule: true,
    default: {
      Server: FakeWebSocketServer,
      WebSocketServer: FakeWebSocketServer,
    },
    Server: FakeWebSocketServer,
    WebSocketServer: FakeWebSocketServer,
  }
})

jest.mock('../../packages/next/src/build/swc', () => ({
  createDefineEnv: () => ({}),
  teardownTraceSubscriber: () => {},
  getBindingsSync: () => ({
    isWasm: false,
    turbo: {
      createProject: (...args: unknown[]) => currentCreateProject(...args),
    },
  }),
}))

jest.mock(
  '../../packages/next/src/next-devtools/server/devtools-config-middleware',
  () => ({
    devToolsConfigMiddleware:
      () => (_req: unknown, _res: unknown, next: () => void) =>
        next(),
    getDevToolsConfig: jest.fn().mockResolvedValue({}),
  })
)

jest.mock(
  '../../packages/next/src/shared/lib/turbopack/manifest-loader',
  () => ({
    TurbopackManifestLoader: class {
      loadBuildManifest() {}
      loadAppPathsManifest() {}
      loadActionManifest() {}
      loadFontManifest() {}
      loadPagesManifest() {}
      loadClientBuildManifest() {}
      loadMiddlewareManifest() {}
      deleteMiddlewareManifest() {}
      getMiddlewareManifest() {
        return undefined
      }
      delete() {}
      writeManifests() {}
    },
  })
)

const { createHotReloaderTurbopack } = jest.requireActual(
  '../../packages/next/src/server/dev/hot-reloader-turbopack'
)
const { handleRouteType } = jest.requireActual(
  '../../packages/next/src/server/dev/turbopack-utils'
)

async function flushMicrotasks(turns = 20) {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve()
  }
}

describe('Turbopack route removed while compiling', () => {
  let tempDir: string
  let distDir: string
  let hotReloader: {
    close: () => void
    ensurePage: (opts: Record<string, unknown>) => Promise<void>
    getCompilationErrors: (page: string) => Promise<Error[]>
  }
  let entrypointsStream: ReturnType<
    typeof createStream<TurbopackResult<RawEntrypointsPayload>>
  >
  let cleanupFns: Array<() => Promise<void>>

  afterEach(async () => {
    hotReloader?.close()
    entrypointsStream?.finish()
    for (const fn of cleanupFns ?? []) {
      await fn().catch(() => {})
    }
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('returns PageNotFoundError and does not publish errors or subscriptions when an App page is removed while writing', async () => {
    tempDir = mkdtempSync(join(tmpdir(), 'next-hmr-removed-route-'))
    distDir = join(tempDir, '.next')
    cleanupFns = []

    const heldWrite = createDeferred<TurbopackResult<WrittenEndpoint>>()
    const brokenEndpoint = createEndpoint(heldWrite.promise)
    const healthyEndpoint = createEndpoint()

    const brokenRoute: Route = {
      type: 'app-page',
      pages: [
        {
          originalName: '/p/page',
          htmlEndpoint: brokenEndpoint,
          rscHmrEndpoint: brokenEndpoint,
        },
      ],
    }
    const healthyRoute: Route = {
      type: 'app-page',
      pages: [
        {
          originalName: '/healthy/page',
          htmlEndpoint: healthyEndpoint,
          rscHmrEndpoint: healthyEndpoint,
        },
      ],
    }

    entrypointsStream = createStream<TurbopackResult<RawEntrypointsPayload>>()
    entrypointsStream.emit(
      createEntrypoints(
        new Map<string, Route>([
          ['/p', brokenRoute],
          ['/healthy', healthyRoute],
        ])
      )
    )

    currentCreateProject = jest.fn().mockResolvedValue({
      value: {
        entrypointsSubscribe: () => entrypointsStream.iterator,
        compilationEventsSubscribe: () => createStream().iterator,
        updateInfoSubscribe: () => createStream().iterator,
        hmrEvents: () => createStream().iterator,
        clientHmrEvents: () => createStream().iterator,
        hmrIdentifiersSubscribe: () => createStream().iterator,
        getSourceMapSync: () => null,
        onExit: jest.fn().mockResolvedValue(undefined),
        shutdown: jest.fn().mockResolvedValue(undefined),
      },
      issues: [],
    })

    hotReloader = await createHotReloaderTurbopack(
      {
        dir: tempDir,
        isSrcDir: false,
        appDir: join(tempDir, 'app'),
        pagesDir: join(tempDir, 'pages'),
        nextConfig: {
          distDir: '.next',
          pageExtensions: ['tsx', 'ts', 'jsx', 'js'],
          images: { unoptimized: false },
          experimental: {},
          turbopack: {},
          logging: {},
        },
        fsChecker: {
          rewrites: { beforeFiles: [], afterFiles: [], fallback: [] },
          previewProps: {
            previewModeId: 'test',
            previewModeSigningKey: 'test',
            previewModeEncryptionKey: 'test',
          },
          appFiles: new Set<string>(),
          pageFiles: new Set<string>(),
          getDynamicRoutes: () => [],
        },
        telemetry: { record: jest.fn() },
        hasVulnerabilityInsight: Promise.resolve(false),
        onDevServerCleanup: (fn: () => Promise<void>) => cleanupFns.push(fn),
      },
      {
        actualMiddlewareFile: undefined,
        actualInstrumentationHookFile: undefined,
        appPathRoutes: undefined,
        middleware: undefined,
        hasAppNotFound: false,
        interceptionRoutes: undefined,
        setAppIsrStatus: undefined,
        resetFetch: jest.fn(),
      },
      distDir,
      jest.fn(),
      { unlock: jest.fn().mockResolvedValue(undefined) }
    )

    // Start compiling /p and hold while writeToDisk() is in flight.
    const ensureBroken = hotReloader.ensurePage({
      page: '/p/page',
      isApp: true,
      url: '/p',
      definition: {
        page: '/p/page',
        bundlePath: 'app/p/page',
        filename: join(tempDir, 'app/p/page.tsx'),
      },
    })
    await flushMicrotasks()
    expect(brokenEndpoint.writeToDisk).toHaveBeenCalledTimes(1)

    // Delete /p from entrypoints while its write is still running.
    entrypointsStream.emit(
      createEntrypoints(new Map<string, Route>([['/healthy', healthyRoute]]))
    )
    await flushMicrotasks(30)

    // Finish /p's compile with a "Module not found" error.
    heldWrite.resolve(
      createWrittenEndpoint([
        createErrorIssue("Module not found: Can't resolve './missing'"),
      ])
    )

    await expect(ensureBroken).rejects.toThrow(PageNotFoundError)

    // Removed /p's compile error must not have been published, and no
    // subscriptions should have been created for it.
    expect(brokenEndpoint.clientChanged).not.toHaveBeenCalled()
    expect(brokenEndpoint.serverChanged).not.toHaveBeenCalled()
    expect(await hotReloader.getCompilationErrors('/p/page')).toEqual([])
    expect(await hotReloader.getCompilationErrors('/healthy/page')).toEqual([])
  })

  describe('with experimental.deferredEntries', () => {
    async function createDeferredEntriesReloader(routes: Map<string, Route>) {
      tempDir = mkdtempSync(join(tmpdir(), 'next-hmr-deferred-entries-'))
      distDir = join(tempDir, '.next')
      cleanupFns = []

      entrypointsStream = createStream<TurbopackResult<RawEntrypointsPayload>>()
      entrypointsStream.emit(createEntrypoints(routes))

      currentCreateProject = jest.fn().mockResolvedValue({
        value: {
          entrypointsSubscribe: () => entrypointsStream.iterator,
          compilationEventsSubscribe: () => createStream().iterator,
          updateInfoSubscribe: () => createStream().iterator,
          hmrEvents: () => createStream().iterator,
          clientHmrEvents: () => createStream().iterator,
          hmrIdentifiersSubscribe: () => createStream().iterator,
          getSourceMapSync: () => null,
          onExit: jest.fn().mockResolvedValue(undefined),
          shutdown: jest.fn().mockResolvedValue(undefined),
        },
        issues: [],
      })

      hotReloader = await createHotReloaderTurbopack(
        {
          dir: tempDir,
          isSrcDir: false,
          appDir: join(tempDir, 'app'),
          pagesDir: join(tempDir, 'pages'),
          nextConfig: {
            distDir: '.next',
            pageExtensions: ['tsx', 'ts', 'jsx', 'js'],
            images: { unoptimized: false },
            experimental: { deferredEntries: ['/deferred'] },
            turbopack: {},
            logging: {},
          },
          fsChecker: {
            rewrites: { beforeFiles: [], afterFiles: [], fallback: [] },
            previewProps: {
              previewModeId: 'test',
              previewModeSigningKey: 'test',
              previewModeEncryptionKey: 'test',
            },
            appFiles: new Set<string>(),
            pageFiles: new Set<string>(),
            getDynamicRoutes: () => [],
          },
          telemetry: { record: jest.fn() },
          hasVulnerabilityInsight: Promise.resolve(false),
          onDevServerCleanup: (fn: () => Promise<void>) => cleanupFns.push(fn),
        },
        {
          actualMiddlewareFile: undefined,
          actualInstrumentationHookFile: undefined,
          appPathRoutes: undefined,
          middleware: undefined,
          hasAppNotFound: false,
          interceptionRoutes: undefined,
          setAppIsrStatus: undefined,
          resetFetch: jest.fn(),
        },
        distDir,
        jest.fn(),
        { unlock: jest.fn().mockResolvedValue(undefined) }
      )
    }

    // Fake timers keep the deferred entry's 100ms polling from running on its
    // own, so a page that waits forever fails the test instead of hanging it.
    beforeEach(() => {
      jest.useFakeTimers()
    })

    afterEach(() => {
      jest.clearAllTimers()
      jest.useRealTimers()
    })

    async function expectToSettleWithin<T>(promise: Promise<T>, ms: number) {
      let settled = false
      promise.then(
        () => {
          settled = true
        },
        () => {
          settled = true
        }
      )
      await jest.advanceTimersByTimeAsync(ms)
      expect(settled).toBe(true)
      await promise
    }

    it.each([
      {
        name: 'the pages error page',
        ensure: {
          page: '/_error',
          definition: {
            page: '/_error',
            bundlePath: 'pages/_error',
            filename: '',
          },
        },
        rejects: undefined,
      },
      {
        name: 'a missing route',
        ensure: {
          page: '/missing/page',
          isApp: true,
          definition: {
            page: '/missing/page',
            bundlePath: 'app/missing/page',
            filename: '',
          },
        },
        rejects: PageNotFoundError,
      },
      {
        name: 'a mis-matched route type',
        ensure: {
          page: '/pages-route',
          isApp: true,
          definition: {
            page: '/pages-route',
            bundlePath: 'pages/pages-route',
            filename: '',
          },
        },
        rejects: 'mis-matched route type',
      },
    ])(
      'builds a deferred page after ensuring $name',
      async ({ ensure, rejects }) => {
        const deferredEndpoint = createEndpoint()
        const deferredRoute: Route = {
          type: 'app-page',
          pages: [
            {
              originalName: '/deferred/page',
              htmlEndpoint: deferredEndpoint,
              rscHmrEndpoint: deferredEndpoint,
            },
          ],
        }
        const pagesRoute: Route = {
          type: 'page',
          htmlEndpoint: createEndpoint(),
          dataEndpoint: createEndpoint(),
        }
        await createDeferredEntriesReloader(
          new Map<string, Route>([
            ['/deferred', deferredRoute],
            ['/pages-route', pagesRoute],
          ])
        )

        const ensured = hotReloader.ensurePage({ url: ensure.page, ...ensure })
        if (rejects) {
          await expect(ensured).rejects.toThrow(rejects)
        } else {
          await ensured
        }

        await expectToSettleWithin(
          hotReloader.ensurePage({
            page: '/deferred/page',
            isApp: true,
            url: '/deferred',
            definition: {
              page: '/deferred/page',
              bundlePath: 'app/deferred/page',
              filename: join(tempDir, 'app/deferred/page.tsx'),
            },
          }),
          2000
        )
        expect(deferredEndpoint.writeToDisk).toHaveBeenCalledTimes(1)
      }
    )
  })

  function createHandleRouteOptions() {
    const manifestLoader = {
      loadBuildManifest: jest.fn(),
      loadPagesManifest: jest.fn(),
      loadClientBuildManifest: jest.fn(),
      loadAppPathsManifest: jest.fn(),
      loadActionManifest: jest.fn(),
      loadFontManifest: jest.fn(),
      loadMiddlewareManifest: jest.fn(),
      deleteMiddlewareManifest: jest.fn(),
      delete: jest.fn(),
      writeManifests: jest.fn(),
    }
    const hooks = {
      handleWrittenEndpoint: jest.fn().mockReturnValue(false),
      subscribeToChanges: jest.fn().mockResolvedValue(undefined),
      subscribeToClientHmrChanges: jest.fn().mockResolvedValue(undefined),
    }
    const currentEntryIssues = new Map()
    const entrypoints = {
      global: {
        app: undefined,
        document: undefined,
        error: undefined,
        middleware: undefined,
        instrumentation: undefined,
      },
      page: new Map<string, unknown>(),
      app: new Map<string, unknown>(),
    }
    return {
      dev: true,
      currentEntryIssues,
      entrypoints,
      manifestLoader,
      devRewrites: undefined,
      productionRewrites: undefined,
      logErrors: false,
      hooks,
    }
  }

  it.each(['page', 'page-api', 'app-page', 'app-route'] as const)(
    'aborts %s without publishing if removed during writeToDisk',
    async (routeType) => {
      const base = createHandleRouteOptions()
      const heldWrite = createDeferred<TurbopackResult<WrittenEndpoint>>()
      const endpoint = createEndpoint(heldWrite.promise)
      const page = routeType.startsWith('app') ? '/p/page' : '/p'

      const route =
        routeType === 'page'
          ? {
              type: 'page',
              htmlEndpoint: endpoint,
              dataEndpoint: createEndpoint(),
            }
          : routeType === 'page-api'
            ? { type: 'page-api', endpoint }
            : routeType === 'app-page'
              ? {
                  type: 'app-page',
                  originalName: page,
                  htmlEndpoint: endpoint,
                  rscHmrEndpoint: endpoint,
                }
              : {
                  type: 'app-route',
                  originalName: page,
                  endpoint,
                  hasActionManifest: false,
                }

      const map =
        routeType === 'page' || routeType === 'page-api'
          ? base.entrypoints.page
          : base.entrypoints.app
      map.set(page, route)

      const promise = handleRouteType({
        ...base,
        page,
        entryName: page,
        pathname: '/p',
        route,
      })

      map.delete(page)
      heldWrite.resolve(
        createWrittenEndpoint([createErrorIssue('stale compile error')])
      )

      await expect(promise).rejects.toThrow(PageNotFoundError)
      expect(base.hooks.handleWrittenEndpoint).not.toHaveBeenCalled()
      expect(base.hooks.subscribeToChanges).not.toHaveBeenCalled()
      expect(base.hooks.subscribeToClientHmrChanges).not.toHaveBeenCalled()
      expect(base.manifestLoader.writeManifests).not.toHaveBeenCalled()
      expect(base.currentEntryIssues.size).toBe(0)
    }
  )

  it('aborts app-page if removed while awaiting subscribeToClientHmrChanges', async () => {
    const base = createHandleRouteOptions()
    const endpoint = createEndpoint(
      Promise.resolve(
        createWrittenEndpoint([createErrorIssue('stale compile error')])
      )
    )
    const route = {
      type: 'app-page',
      originalName: '/p/page',
      htmlEndpoint: endpoint,
      rscHmrEndpoint: endpoint,
    }
    base.entrypoints.app.set('/p/page', route)
    base.hooks.subscribeToClientHmrChanges.mockImplementation(async () => {
      base.entrypoints.app.delete('/p/page')
    })

    await expect(
      handleRouteType({
        ...base,
        page: '/p/page',
        entryName: '/p/page',
        pathname: '/p',
        route,
      })
    ).rejects.toThrow(PageNotFoundError)

    expect(base.hooks.subscribeToChanges).not.toHaveBeenCalled()
    expect(base.manifestLoader.writeManifests).not.toHaveBeenCalled()
    expect(base.currentEntryIssues.size).toBe(0)
  })

  it('cleans up loaded manifests and skips subscriptions if a Pages route is removed during manifest loading', async () => {
    const base = createHandleRouteOptions()
    const endpoint = createEndpoint(
      Promise.resolve(
        createWrittenEndpoint([createErrorIssue('stale compile error')])
      )
    )
    const route = {
      type: 'page',
      htmlEndpoint: endpoint,
      dataEndpoint: createEndpoint(),
    }
    base.entrypoints.page.set('/p', route)
    base.manifestLoader.loadFontManifest.mockImplementation(() => {
      base.entrypoints.page.delete('/p')
    })

    await expect(
      handleRouteType({
        ...base,
        page: '/p',
        entryName: '/p',
        pathname: '/p',
        route,
      })
    ).rejects.toThrow(PageNotFoundError)

    expect(base.manifestLoader.delete).toHaveBeenCalledWith(
      getEntryKey('pages', 'server', '/p')
    )
    expect(base.manifestLoader.writeManifests).not.toHaveBeenCalled()
    expect(base.hooks.subscribeToChanges).not.toHaveBeenCalled()
    expect(base.currentEntryIssues.size).toBe(0)
  })

  it('checks membership using entryName for normalized App metadata routes', async () => {
    const base = createHandleRouteOptions()
    const endpoint = createEndpoint()
    const route = {
      type: 'app-route',
      originalName: '/sitemap.xml/route',
      endpoint,
      hasActionManifest: false,
    }
    base.entrypoints.app.set('/sitemap.xml/route', route)

    await handleRouteType({
      ...base,
      page: '/sitemap/route',
      entryName: '/sitemap.xml/route',
      pathname: '/sitemap.xml',
      route,
    })

    expect(base.manifestLoader.writeManifests).toHaveBeenCalledTimes(1)
  })
})
