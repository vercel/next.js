import { RouteKind } from '../../route-kind'
import { NextRequest } from '../../web/spec-extension/request'
import {
  createRequestStore,
  getAccessedMutableCookies,
} from '../../async-storage/request-store'
import {
  AppRouteRouteModule,
  type AppRouteRouteHandlerContext,
  type AppRouteUserlandModule,
} from './module'
import { workUnitAsyncStorage } from '../../app-render/work-unit-async-storage.external'
import { redirect } from '../../../client/components/redirect'

function createTestContext(): AppRouteRouteHandlerContext {
  return {
    params: undefined,
    previewProps: {
      previewModeId: 'test-id',
      previewModeSigningKey: 'test-signing-key',
      previewModeEncryptionKey: 'test-encryption-key',
    },
    renderOpts: {
      cacheLifeProfiles: {
        default: { stale: 300, revalidate: 900, expire: 4294967294 },
      },
      staticPageGenerationTimeout: 60,
      cacheComponents: false,
      validationLevel: 'warning',
      experimental: {
        authInterrupts: false,
        useCacheTimeout: 0,
        durableUseCacheEntries: false,
      },
      onClose: () => {},
      waitUntil: undefined,
      onAfterTaskError: undefined,
    },
    sharedContext: {
      buildId: 'test-build',
      deploymentId: 'test-deployment',
    },
  }
}

function createModule(
  userland: Partial<AppRouteUserlandModule>
): AppRouteRouteModule {
  return new AppRouteRouteModule({
    definition: {
      kind: RouteKind.APP_ROUTE,
      page: '/api/test/route',
      pathname: '/api/test',
      filename: 'route.ts',
      bundlePath: 'app/api/test/route',
    },
    distDir: '.next',
    relativeProjectDir: '',
    resolvedPagePath: '/app/api/test/route.ts',
    nextConfigOutput: undefined,
    userland: () => userland as AppRouteUserlandModule,
  })
}

describe('getAccessedMutableCookies', () => {
  const implicitTags = {
    tags: [],
    expirationsByCacheKind: new Map(),
  }

  it('returns undefined when mutableCookies was never accessed', () => {
    const store = createRequestStore({
      phase: 'action',
      headers: new Headers({ cookie: 'a=1' }),
      onUpdateCookies: undefined,
      url: { pathname: '/api/test' },
      rootParams: {},
      implicitTags,
      resumeDataCache: null,
      previewProps: undefined,
      isHmrRefresh: false,
      serverComponentsHmrCache: undefined,
      hmrRefreshHash: undefined,
      stagedFallbackParams: null,
    })

    expect(getAccessedMutableCookies(store)).toBeUndefined()
  })

  it('returns mutableCookies once accessed via the getter', () => {
    const store = createRequestStore({
      phase: 'action',
      headers: new Headers({ cookie: 'a=1' }),
      onUpdateCookies: undefined,
      url: { pathname: '/api/test' },
      rootParams: {},
      implicitTags,
      resumeDataCache: null,
      previewProps: undefined,
      isHmrRefresh: false,
      serverComponentsHmrCache: undefined,
      hmrRefreshHash: undefined,
      stagedFallbackParams: null,
    })

    const mutable = store.mutableCookies
    expect(getAccessedMutableCookies(store)).toBe(mutable)
  })

  it('materializes mutableCookies when x-middleware-set-cookie is present', () => {
    const store = createRequestStore({
      phase: 'action',
      headers: { 'x-middleware-set-cookie': 'mw=1; Path=/' },
      onUpdateCookies: undefined,
      url: { pathname: '/api/test' },
      rootParams: {},
      implicitTags,
      resumeDataCache: null,
      previewProps: undefined,
      isHmrRefresh: false,
      serverComponentsHmrCache: undefined,
      hmrRefreshHash: undefined,
      stagedFallbackParams: null,
    })

    const mutable = getAccessedMutableCookies(store)
    expect(mutable).toBeDefined()
    expect(mutable?.get('mw')?.value).toBe('1')
  })
})

describe('AppRouteRouteModule hot path', () => {
  it('returns the exact Response instance without cloning headers when cookies are untouched', async () => {
    const originalResponse = new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json', 'x-custom': '1' },
    })

    let observedStoreType: string | undefined
    const routeModule = createModule({
      GET: async (req) => {
        observedStoreType = workUnitAsyncStorage.getStore()?.type
        expect(req.headers.get('x-req')).toBe('hello')
        return originalResponse
      },
    })

    const req = new NextRequest('http://localhost/api/test', {
      headers: { 'x-req': 'hello', cookie: 'session=abc' },
    })
    const res = await routeModule.handle(req, createTestContext())

    expect(observedStoreType).toBe('request')
    expect(res).toBe(originalResponse)
    expect(res.headers.get('x-custom')).toBe('1')
  })

  it('returns the exact Response instance when cookies are only read, not mutated', async () => {
    const originalResponse = new Response('ok', { status: 200 })
    const routeModule = createModule({
      GET: async () => {
        const store = workUnitAsyncStorage.getStore()
        if (store?.type === 'request') {
          expect(store.mutableCookies.get('session')?.value).toBe('abc')
        }
        return originalResponse
      },
    })

    const req = new NextRequest('http://localhost/api/test', {
      headers: { cookie: 'session=abc' },
    })
    const res = await routeModule.handle(req, createTestContext())

    expect(res).toBe(originalResponse)
  })

  it('merges mutated cookies into the returned response', async () => {
    const routeModule = createModule({
      GET: async () => {
        const store = workUnitAsyncStorage.getStore()
        if (store?.type === 'request') {
          store.mutableCookies.set('token', 'xyz')
        }
        return new Response('ok', {
          status: 200,
          headers: { 'x-custom': '1' },
        })
      },
    })

    const req = new NextRequest('http://localhost/api/test')
    const res = await routeModule.handle(req, createTestContext())

    expect(res.headers.get('x-custom')).toBe('1')
    expect(res.headers.get('set-cookie')).toContain('token=xyz')
  })

  it('preserves mutated cookies on redirect responses', async () => {
    const routeModule = createModule({
      GET: async () => {
        const store = workUnitAsyncStorage.getStore()
        if (store?.type === 'request') {
          store.mutableCookies.set('flash', 'done')
        }
        redirect('/after')
      },
    })

    const req = new NextRequest('http://localhost/api/test')
    const res = await routeModule.handle(req, createTestContext())

    expect(res.status).toBe(307)
    expect(res.headers.get('location')).toBe('/after')
    expect(res.headers.get('set-cookie')).toContain('flash=done')
  })

  it('still rejects request property access inside unstable-cache scopes', async () => {
    const routeModule = createModule({
      GET: async (req) => {
        workUnitAsyncStorage.run(
          {
            type: 'unstable-cache',
            phase: 'render',
            rootParams: undefined,
            consumerWillServerCache: false,
            draftMode: undefined,
            implicitTags: { tags: [], expirationsByCacheKind: new Map() },
          },
          () => {
            void req.headers
          }
        )
        return new Response('ok')
      },
    })

    const req = new NextRequest('http://localhost/api/test')
    await expect(routeModule.handle(req, createTestContext())).rejects.toThrow(
      /unstable_cache/
    )
  })
})
