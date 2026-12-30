/* eslint-env jest */
/**
 * @jest-environment node
 */
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { IncrementalCache } from '../lib/incremental-cache'
import type { AppRouteRouteHandlerContext } from './app-route/module'
import type { WorkStoreContext } from '../async-storage/work-store'
import type { WorkUnitStore } from '../app-render/work-unit-async-storage.external'
import { RouteModule } from './route-module'
import { AppRouteRouteModule } from './app-route/module'
import { RouteKind } from '../route-kind'
import type { RouteDefinition } from '../route-definitions/route-definition'
import { addRequestMeta, type RequestMeta } from '../request-meta'
import { createWorkStore } from '../async-storage/work-store'
import { CloseController } from '../web/web-on-close'
import { NextRequest } from '../web/spec-extension/request'
import { revalidateTag } from '../web/spec-extension/revalidate'
import { workAsyncStorage } from '../app-render/work-async-storage.external'
import { actionAsyncStorage } from '../app-render/action-async-storage.external'
import {
  bindSnapshot,
  createSnapshot,
  runWithRequestStores,
} from '../app-render/async-local-storage'
import { AsyncLocalStorage, AsyncResource } from 'node:async_hooks'
import path from 'node:path'
import vm from 'node:vm'
import { notFound } from '../../client/components/not-found'

class TestAppRouteModule extends RouteModule<any, any> {
  constructor(pathname: string, mockManifests: any) {
    super({
      definition: {
        kind: RouteKind.APP_ROUTE,
        page: `${pathname}/route`,
        pathname,
        filename: 'route.js',
        bundlePath: `app${pathname}/route`,
      } satisfies RouteDefinition,
      userland: {},
      distDir: '.next',
      relativeProjectDir: '.',
    })
    ;(this as unknown as { loadManifests: () => unknown }).loadManifests = () =>
      mockManifests
  }

  public override ensureInstrumentationSync() {
    return {
      absoluteProjectDir: process.cwd(),
      instrumentation: undefined,
    }
  }
}

function createMockManifests() {
  return {
    buildId: 'test-build',
    routesManifest: {
      basePath: '',
      rewrites: { beforeFiles: [], afterFiles: [], fallback: [] },
      caseSensitive: false,
    },
    previewProps: {
      previewModeId: 'id',
      previewModeSigningKey: 'sign',
      previewModeEncryptionKey: 'enc',
    },
    prerenderManifest: {
      routes: {},
      dynamicRoutes: {},
    },
    serverFilesManifest: {
      config: {
        deploymentId: '',
        experimental: {
          removeUncaughtErrorAndRejectionListeners: false,
        },
      },
    },
  }
}

function createReq(url: string): IncomingMessage {
  return {
    url,
    method: 'GET',
    headers: { host: 'localhost:3000' },
  } as unknown as IncomingMessage
}

function createRes(): ServerResponse {
  return {
    getHeader: () => undefined,
    setHeader: () => {},
  } as unknown as ServerResponse
}

describe('RouteModule fast preparation & AppRoute lifecycle regressions', () => {
  it('handles literal-percent static routes without throwing DecodeError in fast and full prepare', () => {
    const mod = new TestAppRouteModule('/100%', createMockManifests())
    const fastResult = mod.prepareSync(createReq('/100%25'), createRes(), {
      srcPage: '/100%/route',
      multiZoneDraftMode: false,
    })
    expect(fastResult).toBeDefined()
    expect(fastResult!.resolvedPathname).toBe('/100%')

    // Force full prepareSync path as well (with cookie header)
    const reqWithCookie = createReq('/100%25')
    reqWithCookie.headers.cookie = 'a=1'
    const fullResult = mod.prepareSync(reqWithCookie, createRes(), {
      srcPage: '/100%/route',
      multiZoneDraftMode: false,
    })
    expect(fullResult).toBeDefined()
    expect(fullResult!.resolvedPathname).toBe('/100%')
  })

  it('preserves CDN nxtP query parameters when fast dynamic match falls back or pathname already matches', () => {
    const mod = new TestAppRouteModule('/api/[slug]', createMockManifests())
    const nonMatchingReq = createReq('/external?nxtPslug=hello')
    const nonMatchingResult = mod.prepareSync(nonMatchingReq, createRes(), {
      srcPage: '/api/[slug]/route',
      multiZoneDraftMode: false,
    })
    expect(nonMatchingResult).toBeDefined()
    expect(nonMatchingResult!.params).toEqual({ slug: 'hello' })
    expect(nonMatchingResult!.resolvedPathname).toBe('/api/hello')

    // Even when the pathname itself matches `/api/[slug]`, CDN `?nxtPslug=...`
    // must take precedence just like full preparation.
    const matchingReq = createReq('/api/path?nxtPslug=target')
    const matchingResult = mod.prepareSync(matchingReq, createRes(), {
      srcPage: '/api/[slug]/route',
      multiZoneDraftMode: false,
    })
    expect(matchingResult).toBeDefined()
    expect(matchingResult!.params).toEqual({ slug: 'target' })
    expect(matchingResult!.resolvedPathname).toBe('/api/target')
  })

  it('computes resolvedPathname from dynamic params rather than a pre-rewrite req.url', () => {
    const mod = new TestAppRouteModule('/api/[slug]', createMockManifests())
    const req = createReq('/external')
    addRequestMeta(req, 'params', { slug: 'target' })

    const result = mod.prepareSync(req, createRes(), {
      srcPage: '/api/[slug]/route',
      multiZoneDraftMode: false,
    })
    expect(result).toBeDefined()
    expect(result!.params).toEqual({ slug: 'target' })
    expect(result!.resolvedPathname).toBe('/api/target')
  })

  it('normalizes dot-segment URLs by falling back to full URL parsing', () => {
    const mod = new TestAppRouteModule('/api/ping', createMockManifests())
    const result = mod.prepareSync(
      createReq('/other/../api/ping'),
      createRes(),
      { srcPage: '/api/ping/route', multiZoneDraftMode: false }
    )
    expect(result).toBeDefined()
    expect(result!.originalPathname).toBe('/api/ping')

    // Percent-encoded dot segments (%2e%2e) and WHATWG-encoded path/query
    // characters must also fall back to parseReqUrl so normalization matches base.
    const dynMod = new TestAppRouteModule(
      '/api/dynamic/[slug]',
      createMockManifests()
    )
    const pctDotResult = dynMod.prepareSync(
      createReq('/api/dynamic/x/%2e%2e/y'),
      createRes(),
      { srcPage: '/api/dynamic/[slug]/route', multiZoneDraftMode: false }
    )
    expect(pctDotResult).toBeDefined()
    expect(pctDotResult!.originalPathname).toBe('/api/dynamic/y')
    expect(pctDotResult!.params).toEqual({ slug: 'y' })

    const encodedCharResult = mod.prepareSync(
      createReq('/api/ping?q=a<b>c'),
      createRes(),
      { srcPage: '/api/ping/route', multiZoneDraftMode: false }
    )
    expect(encodedCharResult).toBeDefined()
    expect(encodedCharResult!.parsedUrl.search).toBe('?q=a%3Cb%3Ec')
  })

  it('preserves query serialization parity with full preparation for valueless and non-canonical query strings', () => {
    const mod = new TestAppRouteModule('/api/test', createMockManifests())

    const flagReq = createReq('/api/test?flag')
    const flagRes = mod.prepareSync(flagReq, createRes(), {
      srcPage: '/api/test/route',
      multiZoneDraftMode: false,
    })
    expect(flagRes).toBeDefined()
    expect(flagReq.url).toBe('/api/test?flag=')

    const bareReq = createReq('/api/test?')
    const bareRes = mod.prepareSync(bareReq, createRes(), {
      srcPage: '/api/test/route',
      multiZoneDraftMode: false,
    })
    expect(bareRes).toBeDefined()
    expect(bareReq.url).toBe('/api/test')

    const canonicalReq = createReq('/api/test?a=1&b=two')
    const canonicalRes = mod.prepareSync(canonicalReq, createRes(), {
      srcPage: '/api/test/route',
      multiZoneDraftMode: false,
    })
    expect(canonicalRes).toBeDefined()
    expect(canonicalReq.url).toBe('/api/test?a=1&b=two')

    // Characters encoded by URLSearchParams.toString() (~ ! ' ( )) must also
    // match full preparation serialization.
    const specialReq = createReq("/api/test?q=a~b(!)'")
    const specialRes = mod.prepareSync(specialReq, createRes(), {
      srcPage: '/api/test/route',
      multiZoneDraftMode: false,
    })
    expect(specialRes).toBeDefined()
    expect(specialReq.url).toBe('/api/test?q=a%7Eb%28%21%29%27')
  })

  it('re-registers the unhandledRejection listener on subsequent warm requests if removed externally', () => {
    const { isUnhandledRejectionListenerRegistered } =
      require('../node-environment-extensions/process-error-handlers') as typeof import('../node-environment-extensions/process-error-handlers')
    const mod = new TestAppRouteModule('/api/test', createMockManifests())
    const savedListeners = process.listeners('unhandledRejection')
    try {
      mod.prepareSync(createReq('/api/test'), createRes(), {
        srcPage: '/api/test/route',
        multiZoneDraftMode: false,
      })
      expect(isUnhandledRejectionListenerRegistered()).toBe(true)

      process.removeAllListeners('unhandledRejection')
      expect(isUnhandledRejectionListenerRegistered()).toBe(false)

      mod.prepareSync(createReq('/api/test'), createRes(), {
        srcPage: '/api/test/route',
        multiZoneDraftMode: false,
      })
      expect(isUnhandledRejectionListenerRegistered()).toBe(true)
    } finally {
      process.removeAllListeners('unhandledRejection')
      for (const listener of savedListeners) {
        process.on('unhandledRejection', listener)
      }
    }
  })

  it('flushes detached revalidateTag calls before response close on 204 buffered responses', async () => {
    const revalidatedTags: string[] = []
    let triggerLateRevalidate: (() => void) | undefined
    const closeCallbacks: Array<() => void> = []
    const waitUntilPromises: Array<Promise<unknown>> = []

    const appRouteMod = new AppRouteRouteModule({
      definition: {
        kind: RouteKind.APP_ROUTE,
        page: '/api/late-reval/route',
        pathname: '/api/late-reval',
        filename: 'route.js',
        bundlePath: 'app/api/late-reval/route',
      } satisfies RouteDefinition,
      userland: async () => ({
        generateStaticParams: undefined,
        GET() {
          const snap = AsyncLocalStorage.snapshot()
          triggerLateRevalidate = () => {
            snap(() => revalidateTag('late-tag', 'max'))
          }
          return new Response(null, { status: 204 })
        },
      }),
      distDir: '.next',
      relativeProjectDir: '.',
      resolvedPagePath: '/app/api/late-reval/route.ts',
      nextConfigOutput: undefined,
    })

    const response = await appRouteMod.handle(
      new NextRequest('http://localhost:3000/api/late-reval'),
      {
        params: undefined,
        previewProps: {
          previewModeId: 'id',
          previewModeSigningKey: 'sign',
          previewModeEncryptionKey: 'enc',
        },
        sharedContext: { buildId: 'test', deploymentId: '' },
        requestUrl: { pathname: '/api/late-reval', search: '' },
        renderOpts: {
          cacheLifeProfiles: {
            max: { stale: 300, revalidate: 60, expire: 3600 },
          },
          experimental: {
            authInterrupts: false,
            useCacheTimeout: undefined,
            durableUseCacheEntries: false,
          },
          incrementalCache: {
            revalidateTag: async (tags: string | string[]) => {
              revalidatedTags.push(...(Array.isArray(tags) ? tags : [tags]))
            },
          } as unknown as IncrementalCache,
          waitUntil: (p: Promise<unknown>) => {
            waitUntilPromises.push(p)
          },
          onClose: (cb: () => void) => {
            closeCallbacks.push(cb)
          },
          supportsDynamicResponse: true,
        } as unknown as AppRouteRouteHandlerContext['renderOpts'],
      }
    )

    expect(response.status).toBe(204)
    expect(triggerLateRevalidate).toBeDefined()
    // Detached async work calls revalidateTag after handler returned, before close.
    triggerLateRevalidate!()
    for (const cb of closeCallbacks) cb()
    await Promise.all(waitUntilPromises)

    expect(revalidatedTags).toContain('late-tag')
  })

  it('registers onClose eagerly so Edge CloseController does not throw when after() runs after close', async () => {
    const closeController = new CloseController()
    const waitUntilPromises: Array<Promise<unknown>> = []
    const workStore = createWorkStore({
      page: '/api/edge-after/route',
      renderOpts: {
        experimental: {
          authInterrupts: false,
          useCacheTimeout: undefined,
          durableUseCacheEntries: false,
        },
        waitUntil: (p: Promise<unknown>) => waitUntilPromises.push(p),
        onClose: (cb: () => void) => closeController.onClose(cb),
      } as unknown as WorkStoreContext['renderOpts'],
      buildId: 'test',
      deploymentId: '',
      previouslyRevalidatedTags: [],
      isPrefetchRequest: false,
      nonce: undefined,
    })

    // Request closes before afterContext is ever accessed.
    closeController.dispatchClose()

    let ran = false
    workAsyncStorage.run(workStore, () => {
      workStore.afterContext.after(
        () => {
          ran = true
        },
        { type: 'request', phase: 'action' } as unknown as WorkUnitStore
      )
    })
    await Promise.all(waitUntilPromises)
    expect(ran).toBe(true)
  })

  it('assimilates foreign-realm Promises and custom thenables on warm handleSyncOrAsync', async () => {
    const createContext = (pathname: string): AppRouteRouteHandlerContext => ({
      params: undefined,
      previewProps: {
        previewModeId: 'id',
        previewModeSigningKey: 'sign',
        previewModeEncryptionKey: 'enc',
      },
      sharedContext: { buildId: 'test', deploymentId: '' },
      requestUrl: { pathname, search: '' },
      renderOpts: {
        cacheLifeProfiles: {},
        experimental: {
          authInterrupts: false,
          useCacheTimeout: undefined,
          durableUseCacheEntries: false,
        },
        waitUntil: () => {},
        onClose: () => {},
        supportsDynamicResponse: true,
      } as unknown as AppRouteRouteHandlerContext['renderOpts'],
    })

    const makeModule = (GET: (req: NextRequest) => unknown) =>
      new AppRouteRouteModule({
        definition: {
          kind: RouteKind.APP_ROUTE,
          page: '/api/thenable/route',
          pathname: '/api/thenable',
          filename: 'route.js',
          bundlePath: 'app/api/thenable/route',
        } satisfies RouteDefinition,
        userland: () => ({
          generateStaticParams: undefined,
          GET: GET as () => Response | Promise<Response>,
        }),
        distDir: '.next',
        relativeProjectDir: '.',
        resolvedPagePath: '/app/api/thenable/route.ts',
        nextConfigOutput: undefined,
      })

    // 1. Foreign-realm native Promise resolving to a 201 Response.
    const foreignMod = makeModule(() => {
      const resp = new Response('from-foreign', { status: 201 })
      return vm.runInNewContext('Promise.resolve(resp)', { resp })
    })
    // Warm up userland via handle(), then exercise warm handleSyncOrAsync.
    const coldForeign = await foreignMod.handle(
      new NextRequest('http://localhost:3000/api/thenable'),
      createContext('/api/thenable')
    )
    expect(coldForeign.status).toBe(201)
    const warmForeignResult = foreignMod.handleSyncOrAsync(
      new NextRequest('http://localhost:3000/api/thenable'),
      createContext('/api/thenable'),
      false
    )
    expect(warmForeignResult).toBeInstanceOf(Promise)
    const warmForeign = await warmForeignResult
    expect(warmForeign.status).toBe(201)
    expect(await warmForeign.text()).toBe('from-foreign')

    // 2. Custom thenable whose .then() returns a non-Promise object / undefined.
    const customThenableMod = makeModule(() => ({
      then(resolve: (value: Response) => void) {
        resolve(new Response('from-thenable', { status: 202 }))
        return { custom: true }
      },
    }))
    await customThenableMod.handle(
      new NextRequest('http://localhost:3000/api/thenable'),
      createContext('/api/thenable')
    )
    const warmThenableResult = customThenableMod.handleSyncOrAsync(
      new NextRequest('http://localhost:3000/api/thenable'),
      createContext('/api/thenable'),
      false
    )
    expect(warmThenableResult).toBeInstanceOf(Promise)
    const warmThenable = await warmThenableResult
    expect(warmThenable.status).toBe(202)
    expect(await warmThenable.text()).toBe('from-thenable')

    // 3. Callable thenable (function with a .then method).
    const callableThenableMod = makeModule(() => {
      const fn = Object.assign(() => {}, {
        then(resolve: (value: Response) => void) {
          resolve(new Response('from-callable', { status: 203 }))
        },
      })
      return fn
    })
    await callableThenableMod.handle(
      new NextRequest('http://localhost:3000/api/thenable'),
      createContext('/api/thenable')
    )
    const warmCallableResult = callableThenableMod.handleSyncOrAsync(
      new NextRequest('http://localhost:3000/api/thenable'),
      createContext('/api/thenable'),
      false
    )
    expect(warmCallableResult).toBeInstanceOf(Promise)
    const warmCallable = await warmCallableResult
    expect(warmCallable.status).toBe(203)
    expect(await warmCallable.text()).toBe('from-callable')

    // 4. Foreign-realm Promise rejecting with notFound() produces 404.
    const foreignRejectMod = makeModule(() => {
      let err: unknown
      try {
        notFound()
      } catch (e) {
        err = e
      }
      return vm.runInNewContext('Promise.reject(err)', { err })
    })
    await foreignRejectMod.handle(
      new NextRequest('http://localhost:3000/api/thenable'),
      createContext('/api/thenable')
    )
    const warmRejectResult = foreignRejectMod.handleSyncOrAsync(
      new NextRequest('http://localhost:3000/api/thenable'),
      createContext('/api/thenable'),
      false
    )
    expect(warmRejectResult).toBeInstanceOf(Promise)
    const warmReject = await warmRejectResult
    expect(warmReject.status).toBe(404)

    // 5. Object whose .then getter throws notFound() goes through handleHandlerError.
    const throwingGetterMod = makeModule(() => ({
      get then() {
        return notFound()
      },
    }))
    await throwingGetterMod.handle(
      new NextRequest('http://localhost:3000/api/thenable'),
      createContext('/api/thenable')
    )
    const warmThrowingGetter = await throwingGetterMod.handleSyncOrAsync(
      new NextRequest('http://localhost:3000/api/thenable'),
      createContext('/api/thenable'),
      false
    )
    expect(warmThrowingGetter.status).toBe(404)
  })

  // Minimal-mode / direct platform fallback-shell invocations pass a literal
  // optional catch-all path (e.g. `/[[...slug]]` or `/%5B%5B...slug%5D%5D`)
  // with no query string and no upstream `meta.params`; normal `next start`
  // routing pre-populates `meta.params`, so this direct-prepare invariant is
  // verified at the RouteModule boundary alongside public e2e optional
  // catch-all coverage.
  it('resolves optional catch-all default/literal paths to empty params when no query is present', () => {
    const rootOptMod = new TestAppRouteModule(
      '/[[...slug]]',
      createMockManifests()
    )
    for (const url of ['/[[...slug]]', '/%5B%5B...slug%5D%5D']) {
      for (const mode of ['fast', 'sync'] as const) {
        const res =
          mode === 'fast'
            ? rootOptMod.prepareSync(createReq(url), createRes(), {
                srcPage: '/[[...slug]]/route',
                multiZoneDraftMode: false,
              })
            : rootOptMod.prepareSync(createReq(url), createRes(), {
                srcPage: '/[[...slug]]/route',
                multiZoneDraftMode: false,
              })
        expect(res).toBeDefined()
        expect(res!.params).toEqual({})
        expect(res!.resolvedPathname).toBe('/')
      }
    }

    const nestedOptMod = new TestAppRouteModule(
      '/api/optional/[[...slug]]',
      createMockManifests()
    )
    for (const url of [
      '/api/optional',
      '/api/optional/[[...slug]]',
      '/api/optional/%5B%5B...slug%5D%5D',
    ]) {
      for (const mode of ['fast', 'sync'] as const) {
        const res =
          mode === 'fast'
            ? nestedOptMod.prepareSync(createReq(url), createRes(), {
                srcPage: '/api/optional/[[...slug]]/route',
                multiZoneDraftMode: false,
              })
            : nestedOptMod.prepareSync(createReq(url), createRes(), {
                srcPage: '/api/optional/[[...slug]]/route',
                multiZoneDraftMode: false,
              })
        expect(res).toBeDefined()
        expect(res!.params).toEqual({})
        expect(res!.resolvedPathname).toBe('/api/optional')
      }
    }
  })

  it('reports isUserlandLoaded() as false until async userland resolves and stays false on rejection', async () => {
    const resolvedMod = new AppRouteRouteModule({
      definition: {
        kind: RouteKind.APP_ROUTE,
        page: '/api/cold-tla/route',
        pathname: '/api/cold-tla',
        filename: 'route.js',
        bundlePath: 'app/api/cold-tla/route',
      } satisfies RouteDefinition,
      userland: async () => ({
        generateStaticParams: undefined,
        GET: () => new Response('ok'),
      }),
      distDir: '.next',
      relativeProjectDir: '.',
      resolvedPagePath: '/app/api/cold-tla/route.ts',
      nextConfigOutput: undefined,
    })

    expect(resolvedMod.isUserlandLoaded()).toBe(false)
    await resolvedMod.ensureUserland()
    expect(resolvedMod.isUserlandLoaded()).toBe(true)

    const rejectedMod = new AppRouteRouteModule({
      definition: {
        kind: RouteKind.APP_ROUTE,
        page: '/api/cold-tla-fail/route',
        pathname: '/api/cold-tla-fail',
        filename: 'route.js',
        bundlePath: 'app/api/cold-tla-fail/route',
      } satisfies RouteDefinition,
      userland: async () => {
        throw new Error('load failed')
      },
      distDir: '.next',
      relativeProjectDir: '.',
      resolvedPagePath: '/app/api/cold-tla-fail/route.ts',
      nextConfigOutput: undefined,
    })

    expect(rejectedMod.isUserlandLoaded()).toBe(false)
    await expect(rejectedMod.ensureUserland()).rejects.toThrow('load failed')
    expect(rejectedMod.isUserlandLoaded()).toBe(false)
  })

  it('does not thrash cachedServerUtils on trailingSlash env mismatch and normalizes pre-populated optional catch-all meta.params', () => {
    const prevTrailingSlash = process.env.__NEXT_TRAILING_SLASH
    delete process.env.__NEXT_TRAILING_SLASH
    try {
      const mod = new TestAppRouteModule(
        '/api/optional/[[...slug]]',
        createMockManifests()
      )
      const req1 = createReq('/api/optional/a/b')
      mod.prepareSync(req1, createRes(), {
        srcPage: '/api/optional/[[...slug]]/route',
        multiZoneDraftMode: false,
      })
      const firstCached = (
        mod as unknown as { cachedServerUtils?: { value: unknown } }
      ).cachedServerUtils?.value

      const req2 = createReq('/api/optional/a/b')
      req2.headers.cookie = 'a=1'
      mod.prepareSync(req2, createRes(), {
        srcPage: '/api/optional/[[...slug]]/route',
        multiZoneDraftMode: false,
      })
      const secondCached = (
        mod as unknown as { cachedServerUtils?: { value: unknown } }
      ).cachedServerUtils?.value
      expect(secondCached).toBe(firstCached)

      // Pre-populated meta.params = { slug: 'index' } must normalize to /api/optional
      const reqMeta = createReq('/api/optional')
      addRequestMeta(reqMeta, 'params', { slug: 'index' })
      const syncRes = mod.prepareSync(reqMeta, createRes(), {
        srcPage: '/api/optional/[[...slug]]/route',
        multiZoneDraftMode: false,
      })

      expect(syncRes!.resolvedPathname).toBe('/api/optional')
    } finally {
      if (prevTrailingSlash !== undefined) {
        process.env.__NEXT_TRAILING_SLASH = prevTrailingSlash
      }
    }
  })

  it('disabling one slotted request AsyncLocalStorage does not disable sibling storages', () => {
    const prevAls = (globalThis as { AsyncLocalStorage?: unknown })
      .AsyncLocalStorage
    ;(globalThis as { AsyncLocalStorage?: unknown }).AsyncLocalStorage =
      AsyncLocalStorage
    try {
      runWithRequestStores(
        { isAppRoute: true, isAction: false },
        { type: 'request' },
        { route: '/api/test' },
        () => {
          actionAsyncStorage.disable()
          expect(actionAsyncStorage.getStore()).toBeUndefined()
          expect(workAsyncStorage.getStore()?.route).toBe('/api/test')
        }
      )
      // Re-entering via runWithRequestStores re-enables the disabled slot
      runWithRequestStores(
        { isAppRoute: true, isAction: true },
        { type: 'request' },
        { route: '/api/test-2' },
        () => {
          expect(actionAsyncStorage.getStore()?.isAction).toBe(true)
          expect(workAsyncStorage.getStore()?.route).toBe('/api/test-2')
        }
      )
    } finally {
      ;(globalThis as { AsyncLocalStorage?: unknown }).AsyncLocalStorage =
        prevAls
    }
  })

  it('memoizes projectDir and distDir in ensureInstrumentationSync when requestMeta.distDir is set and invalidates on overrides', () => {
    class RealProjectPathRouteModule extends RouteModule<any, any> {
      constructor() {
        super({
          definition: {
            kind: RouteKind.APP_ROUTE,
            page: '/api/paths/route',
            pathname: '/api/paths',
            filename: 'route.js',
            bundlePath: 'app/api/paths/route',
          } satisfies RouteDefinition,
          userland: {},
          distDir: '.next',
          relativeProjectDir: '.',
        })
      }
    }

    const mod = new RealProjectPathRouteModule()
    const cwd = process.cwd()
    const distA = path.join(cwd, '.next-a')
    const distB = path.join(cwd, 'nested', '.next-b')
    const expectedProjectDir = path.join(cwd, '.')
    const expectedDistA = path.relative(expectedProjectDir, distA)
    const expectedDistB = path.relative(expectedProjectDir, distB)
    const expectedNestedProjectDir = path.join(cwd, 'apps/web')
    const expectedNestedDistB = path.relative(expectedNestedProjectDir, distB)

    const joinSpy = jest.spyOn(path, 'join')
    const relativeSpy = jest.spyOn(path, 'relative')
    try {
      const req1 = createReq('/api/paths')
      addRequestMeta(req1, 'distDir', distA)
      const res1 = mod.ensureInstrumentationSync(req1)
      expect(res1.absoluteProjectDir).toBe(expectedProjectDir)
      expect(mod.distDir).toBe(expectedDistA)

      joinSpy.mockClear()
      relativeSpy.mockClear()

      // Warm repeat with the same distDir hits the cached tuple without calling path.join/relative.
      const req2 = createReq('/api/paths')
      addRequestMeta(req2, 'distDir', distA)
      const res2 = mod.ensureInstrumentationSync(req2)
      expect(res2.absoluteProjectDir).toBe(res1.absoluteProjectDir)
      expect(joinSpy).not.toHaveBeenCalled()
      expect(relativeSpy).not.toHaveBeenCalled()

      // External mutation of this.distDir is still reconciled on warm hit.
      mod.distDir = 'stale'
      mod.ensureInstrumentationSync(req2)
      expect(mod.distDir).toBe(expectedDistA)
      expect(joinSpy).not.toHaveBeenCalled()
      expect(relativeSpy).not.toHaveBeenCalled()

      // Changing requestMeta.distDir invalidates the cache and updates this.distDir.
      const req3 = createReq('/api/paths')
      addRequestMeta(req3, 'distDir', distB)
      const res3 = mod.ensureInstrumentationSync(req3)
      expect(res3.absoluteProjectDir).toBe(expectedProjectDir)
      expect(mod.distDir).toBe(expectedDistB)
      expect(relativeSpy).toHaveBeenCalledTimes(1)

      // Changing relativeProjectDir invalidates the cache as well.
      const req4 = createReq('/api/paths')
      addRequestMeta(req4, 'relativeProjectDir', 'apps/web')
      addRequestMeta(req4, 'distDir', distB)
      const res4 = mod.ensureInstrumentationSync(req4)
      expect(res4.absoluteProjectDir).toBe(expectedNestedProjectDir)
      expect(mod.distDir).toBe(expectedNestedDistB)
    } finally {
      joinSpy.mockRestore()
      relativeSpy.mockRestore()
    }
  })

  it('captures and restores outer user AsyncLocalStorage via fast AsyncResource without AsyncResource.bind', () => {
    const nodeAsyncHooksSymbol = Symbol.for('@next/node-async-hooks')
    const globalRecord = globalThis as typeof globalThis & {
      AsyncLocalStorage?: unknown
      [nodeAsyncHooksSymbol]?: unknown
    }
    const prevAls = globalRecord.AsyncLocalStorage
    const prevEntry = globalRecord[nodeAsyncHooksSymbol]
    const bindSpy = jest.spyOn(AsyncResource, 'bind')

    try {
      globalRecord.AsyncLocalStorage = AsyncLocalStorage
      globalRecord[nodeAsyncHooksSymbol] = {
        AsyncLocalStorage,
        AsyncResource,
      }

      const outerAls = new AsyncLocalStorage<string>()
      const innerAls = new AsyncLocalStorage<string>()

      outerAls.run('outer-ctx', () => {
        const snapshot = createSnapshot()
        const bound = bindSnapshot((x: number) => ({
          outer: outerAls.getStore(),
          inner: innerAls.getStore(),
          x,
        }))

        expect(bound.name).toBe('')
        expect(bindSpy).not.toHaveBeenCalled()

        innerAls.run('inner-ctx', () => {
          outerAls.run('shadowed', () => {
            expect(
              snapshot(
                (a: number, b: number) => ({
                  outer: outerAls.getStore(),
                  inner: innerAls.getStore(),
                  sum: a + b,
                }),
                4,
                5
              )
            ).toEqual({ outer: 'outer-ctx', inner: undefined, sum: 9 })

            expect(bound(42)).toEqual({
              outer: 'outer-ctx',
              inner: undefined,
              x: 42,
            })
          })
        })
      })
    } finally {
      bindSpy.mockRestore()
      globalRecord.AsyncLocalStorage = prevAls
      globalRecord[nodeAsyncHooksSymbol] = prevEntry
    }
  })

  it('preserves Vary on 500 responses when prepareSync throws on warm invocations of the real app-route template (matching cold failures)', async () => {
    const fs = require('node:fs') as typeof import('node:fs')
    const http = require('node:http') as typeof import('node:http')
    const { transformSync } = await import('../../build/swc')
    const NextNodeServer = (await import('../next-server')).default
    const { NodeModuleLoader } =
      await import('../lib/module-loader/node-module-loader')

    // Load and execute the actual production app-route.ts template so any
    // regression in its pre-commit Vary error boundary fails this test.
    const templatePath = path.resolve(
      __dirname,
      '../../build/templates/app-route.ts'
    )
    const templateDir = path.dirname(templatePath)
    const rawTemplate = fs.readFileSync(templatePath, 'utf8')
    const substitutedTemplate = rawTemplate
      .replace(
        '../../server/route-modules/app-route/module.compiled',
        '../../server/route-modules/app-route/module'
      )
      .replace(
        '// INJECT:nextConfigOutput',
        'const nextConfigOutput = undefined'
      )
      .replaceAll('VAR_DEFINITION_PAGE', '/api/items/[id]/route')
      .replaceAll('VAR_DEFINITION_PATHNAME', '/api/items/[id]')
      .replaceAll('VAR_DEFINITION_FILENAME', 'route.js')
      .replaceAll('VAR_DEFINITION_BUNDLE_PATH', 'app/api/items/[id]/route')
      .replaceAll('VAR_RESOLVED_PAGE_PATH', '/app/api/items/[id]/route.ts')
      .replaceAll(
        "require('VAR_USERLAND') as typeof import('VAR_USERLAND')",
        '({ GET: async () => new Response(JSON.stringify({ ok: true }), { headers: { "content-type": "application/json" } }) })'
      )

    const { code: outputText } = transformSync(substitutedTemplate, {
      filename: templatePath,
      jsc: {
        parser: { syntax: 'typescript' },
        target: 'es2022',
      },
      module: { type: 'commonjs' },
    })

    const templateModule: { exports: Record<string, unknown> } = {
      exports: {},
    }
    const templateRequire = (specifier: string) =>
      specifier.startsWith('.')
        ? require(path.resolve(templateDir, specifier))
        : require(specifier)

    vm.runInThisContext(
      `(function (exports, require, module, __filename, __dirname, Promise) {\n${outputText}\n})`,
      { filename: templatePath }
    )(
      templateModule.exports,
      templateRequire,
      templateModule,
      templatePath,
      templateDir,
      Promise
    )

    const routeEntry = templateModule.exports as {
      handler: (
        req: IncomingMessage,
        res: ServerResponse,
        ctx: {
          requestMeta?: RequestMeta
          waitUntil?: (p: Promise<void>) => void
        }
      ) => Promise<void | null>
      routeModule: AppRouteRouteModule
    }

    const manifests = createMockManifests()
    Object.assign(manifests.serverFilesManifest.config.experimental, {
      runtimeServerDeploymentId: true,
    })
    ;(
      routeEntry.routeModule as unknown as { loadManifests: () => unknown }
    ).loadManifests = () => manifests
    routeEntry.routeModule.ensureInstrumentation = async () => {
      ;(
        routeEntry.routeModule as unknown as {
          isInstrumentationReady: () => boolean
        }
      ).isInstrumentationReady = () => true
      return {
        absoluteProjectDir: process.cwd(),
        instrumentation: undefined,
      }
    }
    routeEntry.routeModule.ensureInstrumentationSync = () => ({
      absoluteProjectDir: process.cwd(),
      instrumentation: undefined,
    })

    const prepareSyncSpy = jest.spyOn(routeEntry.routeModule, 'prepareSync')

    const prevDeploymentId = process.env.NEXT_DEPLOYMENT_ID
    delete process.env.NEXT_DEPLOYMENT_ID

    // Minimal NextNodeServer instance exercising real invokeRouteModule & invokeRouteModuleCold
    const fakeServer = Object.create(NextNodeServer.prototype)
    fakeServer.routeModules = new Map()
    fakeServer.serverOptions = { customServer: false }
    fakeServer.isDev = false
    fakeServer.minimalMode = false
    fakeServer.interceptionRoutePatterns = []
    fakeServer.getWaitUntil = () => undefined

    const loadSpy = jest
      .spyOn(NodeModuleLoader.prototype, 'load')
      .mockResolvedValue(routeEntry)

    const server = http.createServer(async (req, res) => {
      const definition = {
        kind: RouteKind.APP_ROUTE,
        page: '/api/items/[id]/route',
        pathname: '/api/items/[id]',
        filename: 'fake-app-route.js',
        bundlePath: '',
      } satisfies RouteDefinition
      const requestMeta: RequestMeta = {
        invokePath: '/api/items/42',
        match: {
          definition,
          params: { id: '42' },
        },
      }
      try {
        if (req.url === '/warm-direct-throw') {
          fakeServer.routeModules.set('direct-throw.js', {
            handler() {
              throw new Error('sync throw before handler boundary')
            },
          })
          await NextNodeServer.prototype.invokeRouteModule.call(
            fakeServer,
            'direct-throw.js',
            req,
            res,
            requestMeta
          )
          return
        }
        await NextNodeServer.prototype.invokeRouteModule.call(
          fakeServer,
          'fake-app-route.js',
          req,
          res,
          requestMeta
        )
      } catch {
        // Matches start-server.ts outer 500 fallback
        res.statusCode = 500
        res.end('Internal Server Error')
      }
    })

    try {
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve)
      )
      const { port } = server.address() as import('node:net').AddressInfo
      const baseUrl = `http://127.0.0.1:${port}`

      // 1. Cold request (invokeRouteModuleCold -> eager setVaryHeader -> handlerWithTracing -> prepare throws)
      const coldRes = await fetch(`${baseUrl}/api/items/42`)
      expect(coldRes.status).toBe(500)
      expect(await coldRes.text()).toBe('Internal Server Error')

      // 2. Warm request (invokeRouteModule -> deferred Vary -> real app-route.ts handleRequestSyncOrAsync -> prepareSync throws)
      const warmRes = await fetch(`${baseUrl}/api/items/42`)
      expect(warmRes.status).toBe(500)
      expect(await warmRes.text()).toBe('Internal Server Error')
      expect(prepareSyncSpy).toHaveBeenCalledTimes(1)
      expect(warmRes.headers.get('vary')).toBe(coldRes.headers.get('vary'))
      expect(warmRes.headers.get('vary')).toContain('rsc')

      // 3. Direct call to the real app-route.ts handler without invokeRouteModule's
      //    outer catch: proves app-route.ts itself catches synchronous prepareSync
      //    throws, flushes Vary, and rejects asynchronously.
      const directVary =
        'rsc, next-router-state-tree, next-router-prefetch, next-router-segment-prefetch'
      const directResHeaders: Record<string, string> = {}
      const directRes = {
        headersSent: false,
        appendHeader(name: string, value: string) {
          directResHeaders[name.toLowerCase()] = value
        },
        getHeader(name: string) {
          return directResHeaders[name.toLowerCase()]
        },
        setHeader(name: string, value: string) {
          directResHeaders[name.toLowerCase()] = value
        },
      } as unknown as ServerResponse
      const directReq = createReq('/api/items/42')
      const directMeta: RequestMeta = { defaultVaryHeader: directVary }
      const directPromise = routeEntry.handler(directReq, directRes, {
        requestMeta: directMeta,
      })
      await expect(directPromise).rejects.toThrow(/NEXT_DEPLOYMENT_ID/)
      expect(directResHeaders.vary).toBe(directVary)
      expect(directMeta.defaultVaryHeader).toBeUndefined()

      // 4. Warm direct throw inside invokeRouteModule catch
      const directThrowRes = await fetch(`${baseUrl}/warm-direct-throw`)
      expect(directThrowRes.status).toBe(500)
      expect(directThrowRes.headers.get('vary')).toBe(
        coldRes.headers.get('vary')
      )
    } finally {
      prepareSyncSpy.mockRestore()
      loadSpy.mockRestore()
      if (prevDeploymentId !== undefined) {
        process.env.NEXT_DEPLOYMENT_ID = prevDeploymentId
      }
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })

  it('exposes full response headers to late close listeners attached during async request processing on the real app-route template', async () => {
    const fs = require('node:fs') as typeof import('node:fs')
    const http = require('node:http') as typeof import('node:http')
    const { transformSync } = await import('../../build/swc')
    const NextNodeServer = (await import('../next-server')).default
    const { NodeModuleLoader } =
      await import('../lib/module-loader/node-module-loader')
    const { NextResponse } = await import('../web/spec-extension/response')

    const templatePath = path.resolve(
      __dirname,
      '../../build/templates/app-route.ts'
    )
    const templateDir = path.dirname(templatePath)
    const rawTemplate = fs.readFileSync(templatePath, 'utf8')
    let activeRes: ServerResponse | undefined
    const observedHeaders: Array<import('node:http').OutgoingHttpHeaders> = []

    const substitutedTemplate = rawTemplate
      .replace(
        '../../server/route-modules/app-route/module.compiled',
        '../../server/route-modules/app-route/module'
      )
      .replace(
        '// INJECT:nextConfigOutput',
        'const nextConfigOutput = undefined'
      )
      .replaceAll('VAR_DEFINITION_PAGE', '/api/late-close/route')
      .replaceAll('VAR_DEFINITION_PATHNAME', '/api/late-close')
      .replaceAll('VAR_DEFINITION_FILENAME', 'route.js')
      .replaceAll('VAR_DEFINITION_BUNDLE_PATH', 'app/api/late-close/route')
      .replaceAll('VAR_RESOLVED_PAGE_PATH', '/app/api/late-close/route.ts')
      .replaceAll(
        "require('VAR_USERLAND') as typeof import('VAR_USERLAND')",
        "require('__late_close_userland__')"
      )

    const lateCloseUserland = {
      GET: async (req: Request) => {
        // Attach a late close listener during async handler execution (after
        // NextNodeServer.invokeRouteModule already deferred Vary and after
        // AfterContext registered its own internal onClose listener).
        await Promise.resolve()
        if (req.headers.get('x-attach-late-close') === '1' && activeRes) {
          const res = activeRes
          res.on('close', () => {
            observedHeaders.push(res.getHeaders())
          })
        }
        return NextResponse.json({ ok: true })
      },
    }

    const { code: outputText } = transformSync(substitutedTemplate, {
      filename: templatePath,
      jsc: {
        parser: { syntax: 'typescript' },
        target: 'es2022',
      },
      module: { type: 'commonjs' },
    })

    const templateModule: { exports: Record<string, unknown> } = {
      exports: {},
    }
    const templateRequire = (specifier: string) =>
      specifier === '__late_close_userland__'
        ? lateCloseUserland
        : specifier.startsWith('.')
          ? require(path.resolve(templateDir, specifier))
          : require(specifier)

    vm.runInThisContext(
      `(function (exports, require, module, __filename, __dirname, Promise) {\n${outputText}\n})`,
      { filename: templatePath }
    )(
      templateModule.exports,
      templateRequire,
      templateModule,
      templatePath,
      templateDir,
      Promise
    )

    const routeEntry = templateModule.exports as {
      handler: (
        req: IncomingMessage,
        res: ServerResponse,
        ctx: {
          requestMeta?: RequestMeta
          waitUntil?: (p: Promise<void>) => void
        }
      ) => Promise<void | null>
      routeModule: AppRouteRouteModule
    }

    const manifests = createMockManifests()
    Object.assign(manifests.serverFilesManifest.config.experimental, {
      instantInsights: { validationLevel: 'off' },
    })
    ;(
      routeEntry.routeModule as unknown as { loadManifests: () => unknown }
    ).loadManifests = () => manifests
    routeEntry.routeModule.ensureInstrumentation = async () => {
      ;(
        routeEntry.routeModule as unknown as {
          isInstrumentationReady: () => boolean
        }
      ).isInstrumentationReady = () => true
      return {
        absoluteProjectDir: process.cwd(),
        instrumentation: undefined,
      }
    }
    routeEntry.routeModule.ensureInstrumentationSync = () => ({
      absoluteProjectDir: process.cwd(),
      instrumentation: undefined,
    })

    const fakeServer = Object.create(NextNodeServer.prototype)
    fakeServer.routeModules = new Map()
    fakeServer.serverOptions = { customServer: false }
    fakeServer.isDev = false
    fakeServer.minimalMode = false
    fakeServer.interceptionRoutePatterns = []
    fakeServer.getWaitUntil = () => undefined

    const loadSpy = jest
      .spyOn(NodeModuleLoader.prototype, 'load')
      .mockResolvedValue(routeEntry)

    let uninstrumentedHeaderNames: string[] | undefined
    const server = http.createServer(async (req, res) => {
      activeRes = res
      const definition = {
        kind: RouteKind.APP_ROUTE,
        page: '/api/late-close/route',
        pathname: '/api/late-close',
        filename: 'late-close.js',
        bundlePath: '',
      } satisfies RouteDefinition
      const requestMeta: RequestMeta = {
        invokePath: '/api/late-close',
        match: {
          definition,
          params: {},
        },
      }
      try {
        await NextNodeServer.prototype.invokeRouteModule.call(
          fakeServer,
          'late-close.js',
          req,
          res,
          requestMeta
        )
        if (req.headers['x-attach-late-close'] !== '1') {
          uninstrumentedHeaderNames = res.getHeaderNames()
        }
      } catch (err) {
        res.statusCode = 500
        res.end(String(err))
      }
    })

    try {
      await new Promise<void>((resolve) =>
        server.listen(0, '127.0.0.1', resolve)
      )
      const { port } = server.address() as import('node:net').AddressInfo
      const baseUrl = `http://127.0.0.1:${port}`

      // 1. Cold request with late close listener
      const coldRes = await fetch(`${baseUrl}/api/late-close`, {
        headers: { 'x-attach-late-close': '1' },
      })
      expect(coldRes.status).toBe(200)
      await coldRes.json()
      await new Promise((r) => setTimeout(r, 20))

      // 2. Warm request with late close listener (must match cold header visibility)
      const warmLateRes = await fetch(`${baseUrl}/api/late-close`, {
        headers: { 'x-attach-late-close': '1' },
      })
      expect(warmLateRes.status).toBe(200)
      await warmLateRes.json()
      await new Promise((r) => setTimeout(r, 20))

      expect(observedHeaders).toHaveLength(2)
      expect(observedHeaders[0]).toMatchObject({
        'content-type': 'application/json',
        'content-length': 11,
      })
      expect(String(observedHeaders[0].vary)).toContain('rsc')
      expect(observedHeaders[1]).toEqual(observedHeaders[0])

      // 3. Warm uninstrumented request (only Next.js's internal onClose listener)
      //    still keeps the deferred raw-array writeHead fast path.
      const warmFastRes = await fetch(`${baseUrl}/api/late-close`)
      expect(warmFastRes.status).toBe(200)
      expect(warmFastRes.headers.get('vary')).toContain('rsc')
      expect(await warmFastRes.json()).toEqual({ ok: true })
      expect(uninstrumentedHeaderNames).toEqual([])
    } finally {
      loadSpy.mockRestore()
      server.closeAllConnections()
      await new Promise<void>((resolve) => server.close(() => resolve()))
    }
  })
})
