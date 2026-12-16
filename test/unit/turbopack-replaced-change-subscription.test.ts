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
import { HMR_MESSAGE_SENT_TO_BROWSER } from '../../packages/next/dist/server/dev/hot-reloader-types'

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

/**
 * Models the async iterator returned by `subscribe()` in
 * `packages/next/src/build/swc/index.ts`, where `iterator.return` sets
 * `canceled = true` and rejects a pending `waiting` promise without invoking
 * `AsyncGenerator.prototype.return`, so the generator's `finally` block
 * (`rootTaskDispose`) only runs once `.next()` resumes past the current `yield`.
 */
function createSubscribeIterator<T>() {
  const buffer: Array<{ err?: unknown; value?: T }> = []
  let waiting:
    | { resolve: (value: T) => void; reject: (error: unknown) => void }
    | undefined
  let canceled = false
  let disposed = false
  let ignoreCancelOnCurrentWait = false
  let heldWaiting:
    | { resolve: (value: T) => void; reject: (error: unknown) => void }
    | undefined

  function waitNext() {
    return new Promise<T>((resolve, reject) => {
      waiting = { resolve, reject }
    })
  }

  async function* createIterator() {
    try {
      while (!canceled) {
        if (buffer.length > 0) {
          const item = buffer.shift()!
          if (item.err !== undefined) throw item.err
          yield item.value as T
        } else {
          yield waitNext()
        }
      }
    } catch (e) {
      if (e === CANCEL) return
      throw e
    } finally {
      disposed = true
    }
  }

  const iterator = createIterator()
  iterator.return = async () => {
    canceled = true
    if (waiting) {
      if (ignoreCancelOnCurrentWait) {
        // Models a native result that was already delivered before return()
        // set canceled, so the pending promise settles with that result/error
        // after replacement rather than rejecting with CANCEL.
        heldWaiting = waiting
        waiting = undefined
      } else {
        const current = waiting
        waiting = undefined
        current.reject(CANCEL)
      }
    }
    return { value: undefined, done: true } as IteratorReturnResult<never>
  }

  return {
    iterator,
    isDisposed: () => disposed,
    /**
     * Keeps the current pending `next()` alive across `return()` so the test
     * can resume it with a stale value, error, or normal completion after a
     * replacement subscription already owns the key.
     */
    preserveInFlightWaitAcrossReturn() {
      ignoreCancelOnCurrentWait = true
    },
    resolvePreservedWait(value: T) {
      const current = heldWaiting
      heldWaiting = undefined
      if (!current) {
        throw new Error('Expected a preserved in-flight wait')
      }
      current.resolve(value)
    },
    rejectPreservedWait(err: unknown) {
      const current = heldWaiting
      heldWaiting = undefined
      if (!current) {
        throw new Error('Expected a preserved in-flight wait')
      }
      current.reject(err)
    },
    completePreservedWait() {
      const current = heldWaiting
      heldWaiting = undefined
      if (!current) {
        throw new Error('Expected a preserved in-flight wait')
      }
      current.reject(CANCEL)
    },
    emit(value: T) {
      if (waiting) {
        const current = waiting
        waiting = undefined
        current.resolve(value)
      } else {
        buffer.push({ value })
      }
    },
    finish() {
      canceled = true
      if (waiting) {
        const current = waiting
        waiting = undefined
        current.reject(CANCEL)
      }
      if (heldWaiting) {
        const current = heldWaiting
        heldWaiting = undefined
        current.reject(CANCEL)
      }
    },
  }
}

function createWrittenEndpoint(): TurbopackResult<WrittenEndpoint> {
  return {
    value: {
      type: 'nodejs',
      entryPath: 'page.js',
      serverHmrEntryPaths: [],
      clientPaths: [],
      serverPaths: [],
      config: {},
    },
    issues: [],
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

type RawEntrypointsPayload = {
  routes: Map<string, Route>
  pagesDocumentEndpoint: Endpoint | undefined
  pagesAppEndpoint: Endpoint | undefined
  pagesErrorEndpoint: Endpoint | undefined
  middleware: { endpoint: Endpoint; isProxy: boolean } | undefined
  instrumentation: { nodeJs: Endpoint; edge: Endpoint } | undefined
}

function createEntrypoints(
  overrides: Partial<RawEntrypointsPayload> = {}
): TurbopackResult<RawEntrypointsPayload> {
  return {
    value: {
      routes: new Map(),
      pagesDocumentEndpoint: undefined,
      pagesAppEndpoint: undefined,
      pagesErrorEndpoint: undefined,
      middleware: undefined,
      instrumentation: undefined,
      ...overrides,
    },
    issues: [],
  }
}

class FakeWebSocket extends EventEmitter {
  sent: Array<Record<string, unknown>> = []
  readyState = 1
  send(data: string) {
    this.sent.push(JSON.parse(data))
  }
  addEventListener(event: string, listener: (...args: unknown[]) => void) {
    this.on(event, listener)
  }
  terminate() {
    this.emit('close')
  }
}

let lastFakeClient: FakeWebSocket | undefined
let currentCreateProject: jest.Mock

jest.mock('next/dist/compiled/ws', () => {
  class FakeWebSocketServer {
    handleUpgrade(
      _req: unknown,
      _socket: unknown,
      _head: unknown,
      cb: (client: FakeWebSocket) => void
    ) {
      const client = new FakeWebSocket()
      lastFakeClient = client
      cb(client)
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

const { createTurbopackDevRouteSnapshot } = jest.requireActual(
  '../../packages/next/src/server/lib/router-utils/dev-route-snapshot'
)

// The dev server passes the hot reloader a route publisher, which also writes
// route types and editor tooling. These tests only need the route snapshot
// that ensurePage looks routes up in.
function createRoutePublisher(nextConfig: Record<string, unknown>) {
  return {
    sortedRoutes: [],
    install: (entrypoints: unknown) =>
      createTurbopackDevRouteSnapshot(entrypoints, nextConfig),
    publish: async () => {},
    watchConfig: async () => {},
  }
}

async function flushMicrotasks(turns = 15) {
  for (let i = 0; i < turns; i++) {
    await Promise.resolve()
  }
}

async function flushDebouncedMessages() {
  await jest.advanceTimersByTimeAsync(10)
}

function makeAppPageRoute(
  serverSub: ReturnType<typeof createSubscribeIterator<TurbopackResult<void>>>,
  clientSub: ReturnType<typeof createSubscribeIterator<TurbopackResult<void>>>
) {
  const endpoint: Endpoint = {
    writeToDisk: jest.fn().mockResolvedValue(createWrittenEndpoint()),
    serverChanged: jest.fn().mockResolvedValue(serverSub.iterator),
    clientChanged: jest.fn().mockResolvedValue(clientSub.iterator),
    lazyChanged: jest
      .fn()
      .mockResolvedValue(createSubscribeIterator().iterator),
  }
  const route: Route = {
    type: 'app-page',
    appPaths: ['/p/page'],
    pageFiles: [{ appPath: '/p/page', sourcePath: 'app/p/page.tsx' }],
    isInternal: false,
    pages: [
      {
        originalName: '/p/page',
        htmlEndpoint: endpoint,
        rscHmrEndpoint: endpoint,
      },
    ],
  }
  return { route, endpoint }
}

describe('Turbopack replaced change subscriptions', () => {
  let tempDir: string
  let distDir: string
  let hotReloader: {
    close: () => void
    ensurePage: (opts: Record<string, unknown>) => Promise<void>
    getCompilationErrors: (page: string) => Promise<Error[]>
    onHMR: (
      req: Record<string, unknown>,
      socket: Record<string, unknown>,
      head: Buffer,
      onUpgrade: (client: unknown, opts: unknown) => void
    ) => void
  }
  let entrypointsStream: ReturnType<
    typeof createSubscribeIterator<TurbopackResult<RawEntrypointsPayload>>
  >
  let cleanupFns: Array<() => Promise<void>>

  async function setup(
    initialEntrypoints: TurbopackResult<RawEntrypointsPayload>
  ) {
    tempDir = mkdtempSync(join(tmpdir(), 'next-hmr-sub-test-'))
    distDir = join(tempDir, '.next')
    cleanupFns = []
    lastFakeClient = undefined

    entrypointsStream =
      createSubscribeIterator<TurbopackResult<RawEntrypointsPayload>>()
    const compilationEventsStream = createSubscribeIterator<unknown>()
    const updateInfoStream = createSubscribeIterator<unknown>()

    // Pre-buffer initial entrypoints because createHotReloaderTurbopack awaits
    // the first entrypoints batch before returning.
    entrypointsStream.emit(initialEntrypoints)

    currentCreateProject = jest.fn().mockResolvedValue({
      value: {
        entrypointsSubscribe: () => entrypointsStream.iterator,
        compilationEventsSubscribe: () => compilationEventsStream.iterator,
        updateInfoSubscribe: () => updateInfoStream.iterator,
        hmrEvents: () => createSubscribeIterator().iterator,
        clientHmrEvents: () => createSubscribeIterator().iterator,
        hmrIdentifiersSubscribe: () => createSubscribeIterator().iterator,
        getSourceMapSync: () => null,
        onExit: jest.fn().mockResolvedValue(undefined),
        shutdown: jest.fn().mockResolvedValue(undefined),
      },
      issues: [],
    })

    const opts = {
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
    }

    const serverFields = {
      actualMiddlewareFile: undefined,
      actualInstrumentationHookFile: undefined,
      appPathRoutes: undefined,
      middleware: undefined,
      hasAppNotFound: false,
      interceptionRoutes: undefined,
      setAppIsrStatus: undefined,
      resetFetch: jest.fn(),
    }

    const lockfile = { unlock: jest.fn().mockResolvedValue(undefined) }

    hotReloader = await createHotReloaderTurbopack(
      opts,
      serverFields,
      distDir,
      jest.fn(),
      lockfile,
      undefined,
      createRoutePublisher(opts.nextConfig)
    )
    await flushMicrotasks(20)

    hotReloader.onHMR(
      { url: '/_next/webpack-hmr' },
      {},
      Buffer.alloc(0),
      () => {}
    )
    await flushMicrotasks(10)

    return {
      client: lastFakeClient!,
      ensurePageP: () =>
        hotReloader.ensurePage({
          page: '/p/page',
          isApp: true,
          url: '/p',
        }),
      async pushEntrypoints(next: TurbopackResult<RawEntrypointsPayload>) {
        entrypointsStream.emit(next)
        await flushMicrotasks(30)
      },
    }
  }

  beforeEach(() => {
    jest.useFakeTimers()
  })

  afterEach(async () => {
    hotReloader?.close()
    entrypointsStream?.finish()
    for (const fn of cleanupFns ?? []) {
      await fn().catch(() => {})
    }
    jest.useRealTimers()
    if (tempDir) {
      rmSync(tempDir, { recursive: true, force: true })
    }
  })

  it('does not record stale compile errors from a replaced route subscription and disposes its generator', async () => {
    const sub1 = createSubscribeIterator<TurbopackResult<void>>()
    const clientSub1 = createSubscribeIterator<TurbopackResult<void>>()
    const sub2 = createSubscribeIterator<TurbopackResult<void>>()
    const clientSub2 = createSubscribeIterator<TurbopackResult<void>>()

    const page1 = makeAppPageRoute(sub1, clientSub1)
    const page2 = makeAppPageRoute(sub2, clientSub2)

    const { ensurePageP, pushEntrypoints } = await setup(
      createEntrypoints({ routes: new Map([['/p', page1.route]]) })
    )

    await ensurePageP()
    expect(page1.endpoint.serverChanged).toHaveBeenCalledTimes(1)

    // Keep sub1's in-flight wait alive across unsubscribe so its already-delivered
    // compile error resumes after page2's healthy subscription owns the key.
    sub1.preserveInFlightWaitAcrossReturn()
    await pushEntrypoints(createEntrypoints())
    await pushEntrypoints(
      createEntrypoints({ routes: new Map([['/p', page2.route]]) })
    )
    await ensurePageP()
    expect(page2.endpoint.serverChanged).toHaveBeenCalledTimes(1)

    sub1.resolvePreservedWait({
      value: undefined,
      issues: [createErrorIssue("Module not found: Can't resolve './broken'")],
    })
    await flushMicrotasks(20)

    const errors = await hotReloader.getCompilationErrors('/p/page')
    expect(errors).toEqual([])
    expect(sub1.isDisposed()).toBe(true)

    sub2.finish()
    clientSub1.finish()
    clientSub2.finish()
  })

  it('does not announce stale MIDDLEWARE_CHANGES after middleware is replaced during message creation', async () => {
    const mwSub1 = createSubscribeIterator<TurbopackResult<void>>()
    const mwSub2 = createSubscribeIterator<TurbopackResult<void>>()

    let writeCount1 = 0
    const heldChangeWrite = createDeferred<TurbopackResult<WrittenEndpoint>>()
    const mwEndpoint1: Endpoint = {
      writeToDisk: jest.fn(() => {
        writeCount1++
        if (writeCount1 === 1) {
          return Promise.resolve(createWrittenEndpoint())
        }
        return heldChangeWrite.promise
      }),
      serverChanged: jest.fn().mockResolvedValue(mwSub1.iterator),
      clientChanged: jest
        .fn()
        .mockResolvedValue(createSubscribeIterator().iterator),
      lazyChanged: jest
        .fn()
        .mockResolvedValue(createSubscribeIterator().iterator),
    }

    const mwEndpoint2: Endpoint = {
      writeToDisk: jest.fn().mockResolvedValue(createWrittenEndpoint()),
      serverChanged: jest.fn().mockResolvedValue(mwSub2.iterator),
      clientChanged: jest
        .fn()
        .mockResolvedValue(createSubscribeIterator().iterator),
      lazyChanged: jest
        .fn()
        .mockResolvedValue(createSubscribeIterator().iterator),
    }

    const { client, pushEntrypoints } = await setup(
      createEntrypoints({
        middleware: { endpoint: mwEndpoint1, isProxy: false },
      })
    )

    // Trigger a change on middleware 1; its createMessage awaits writeToDisk().
    mwSub1.emit({ value: undefined, issues: [] })
    await flushMicrotasks(10)
    expect(mwEndpoint1.writeToDisk).toHaveBeenCalledTimes(2)

    // Remove and re-add middleware while middleware 1's createMessage is held.
    await pushEntrypoints(createEntrypoints())
    await pushEntrypoints(
      createEntrypoints({
        middleware: { endpoint: mwEndpoint2, isProxy: false },
      })
    )
    await flushDebouncedMessages()

    // Clear messages from the legitimate remove/re-add.
    client.sent.length = 0

    // Resume middleware 1's held writeToDisk().
    heldChangeWrite.resolve(createWrittenEndpoint())
    await flushMicrotasks(20)
    await flushDebouncedMessages()

    const middlewareMessages = client.sent.filter(
      (msg) => msg.type === HMR_MESSAGE_SENT_TO_BROWSER.MIDDLEWARE_CHANGES
    )
    expect(middlewareMessages).toEqual([])

    mwSub2.finish()
  })

  it('does not let a replaced subscription exit or error delete its replacement or send RELOAD_PAGE', async () => {
    const sub1 = createSubscribeIterator<TurbopackResult<void>>()
    const clientSub1 = createSubscribeIterator<TurbopackResult<void>>()
    const sub2 = createSubscribeIterator<TurbopackResult<void>>()
    const clientSub2 = createSubscribeIterator<TurbopackResult<void>>()
    const sub3 = createSubscribeIterator<TurbopackResult<void>>()
    const clientSub3 = createSubscribeIterator<TurbopackResult<void>>()

    const page1 = makeAppPageRoute(sub1, clientSub1)
    const page2 = makeAppPageRoute(sub2, clientSub2)
    const page3 = makeAppPageRoute(sub3, clientSub3)

    const { client, ensurePageP, pushEntrypoints } = await setup(
      createEntrypoints({ routes: new Map([['/p', page1.route]]) })
    )

    await ensurePageP()
    expect(page1.endpoint.serverChanged).toHaveBeenCalledTimes(1)

    // Replace page1 with page2 while sub1's wait is still pending, then let
    // sub1 finish normally. It must not delete page2's subscription.
    sub1.preserveInFlightWaitAcrossReturn()
    await pushEntrypoints(createEntrypoints())
    await pushEntrypoints(
      createEntrypoints({ routes: new Map([['/p', page2.route]]) })
    )
    await ensurePageP()
    expect(page2.endpoint.serverChanged).toHaveBeenCalledTimes(1)

    sub1.completePreservedWait()
    await flushMicrotasks(20)

    // Re-ensuring /p must reuse page2's subscription rather than creating another.
    await ensurePageP()
    expect(page2.endpoint.serverChanged).toHaveBeenCalledTimes(1)

    // Replace page2 with page3 while sub2's wait is still pending, then fail
    // sub2. It must neither delete page3's subscription nor send RELOAD_PAGE.
    sub2.preserveInFlightWaitAcrossReturn()
    clientSub2.preserveInFlightWaitAcrossReturn()
    await pushEntrypoints(createEntrypoints())
    await pushEntrypoints(
      createEntrypoints({ routes: new Map([['/p', page3.route]]) })
    )
    await ensurePageP()
    expect(page3.endpoint.serverChanged).toHaveBeenCalledTimes(1)
    expect(page3.endpoint.clientChanged).toHaveBeenCalledTimes(1)
    await flushDebouncedMessages()
    client.sent.length = 0

    sub2.rejectPreservedWait(new Error('old server watch failed'))
    clientSub2.rejectPreservedWait(new Error('old client watch failed'))
    await flushMicrotasks(20)
    await flushDebouncedMessages()

    expect(
      client.sent.filter(
        (msg) => msg.type === HMR_MESSAGE_SENT_TO_BROWSER.RELOAD_PAGE
      )
    ).toEqual([])

    // Both server and client subscriptions for page3 must remain registered.
    await ensurePageP()
    expect(page3.endpoint.serverChanged).toHaveBeenCalledTimes(1)
    expect(page3.endpoint.clientChanged).toHaveBeenCalledTimes(1)

    sub3.finish()
    clientSub1.finish()
    clientSub3.finish()
  })

  it('ignores stale changes from a replaced client HMR subscription and disposes its generator', async () => {
    const sub1 = createSubscribeIterator<TurbopackResult<void>>()
    const clientSub1 = createSubscribeIterator<TurbopackResult<void>>()
    const sub2 = createSubscribeIterator<TurbopackResult<void>>()
    const clientSub2 = createSubscribeIterator<TurbopackResult<void>>()

    const page1 = makeAppPageRoute(sub1, clientSub1)
    const page2 = makeAppPageRoute(sub2, clientSub2)

    const { client, ensurePageP, pushEntrypoints } = await setup(
      createEntrypoints({ routes: new Map([['/p', page1.route]]) })
    )

    const initialConnected = client.sent.find(
      (msg) => msg.type === HMR_MESSAGE_SENT_TO_BROWSER.TURBOPACK_CONNECTED
    )
    const initialVersion = (
      initialConnected?.data as { hmrVersion: string } | undefined
    )?.hmrVersion

    await ensurePageP()

    clientSub1.preserveInFlightWaitAcrossReturn()
    await pushEntrypoints(createEntrypoints())
    await pushEntrypoints(
      createEntrypoints({ routes: new Map([['/p', page2.route]]) })
    )
    await ensurePageP()

    clientSub1.resolvePreservedWait({ value: undefined, issues: [] })
    await flushMicrotasks(20)

    expect(clientSub1.isDisposed()).toBe(true)

    // A stale client change must not advance clientHmrVersion.
    hotReloader.onHMR(
      { url: '/_next/webpack-hmr' },
      {},
      Buffer.alloc(0),
      () => {}
    )
    await flushMicrotasks(10)
    const nextConnected = lastFakeClient?.sent.find(
      (msg) => msg.type === HMR_MESSAGE_SENT_TO_BROWSER.TURBOPACK_CONNECTED
    )
    expect(
      (nextConnected?.data as { hmrVersion: string } | undefined)?.hmrVersion
    ).toBe(initialVersion)

    sub1.finish()
    sub2.finish()
    clientSub2.finish()
  })
})
