import type { IncomingHttpHeaders } from 'http'
import { RouteKind } from '../../route-kind'
import { NextRequest } from '../../web/spec-extension/request'
import { NextResponse } from '../../web/spec-extension/response'
import {
  createRequestStore,
  getAccessedMutableCookies,
  synchronizeMutableCookies,
} from '../../async-storage/request-store'
import {
  AppRouteRouteModule,
  type AppRouteRouteHandlerContext,
  type AppRouteUserlandModule,
} from './module'
import { workAsyncStorage } from '../../app-render/work-async-storage.external'
import {
  workUnitAsyncStorage,
  type RequestStore,
  type WorkUnitStore,
} from '../../app-render/work-unit-async-storage.external'
import { actionAsyncStorage } from '../../app-render/action-async-storage.external'
import { cookies } from '../../request/cookies'
import { draftMode } from '../../request/draft-mode'
import { headers as nextHeaders } from '../../request/headers'
import { after } from '../../after'
import {
  redirect,
  permanentRedirect,
} from '../../../client/components/redirect'
import { notFound } from '../../../client/components/not-found'
import {
  appendMutableCookies,
  getModifiedCookieValues,
} from '../../web/spec-extension/adapters/request-cookies'
import { NEXT_PATCH_SYMBOL } from '../../lib/patch-fetch-symbol'
import { createDynamicTrackingState } from '../../app-render/dynamic-rendering'
import { createPrerenderResumeDataCache } from '../../resume-data-cache/resume-data-cache'
import { INFINITE_CACHE } from '../../../lib/constants'
import { StaticGenBailoutError } from '../../../client/components/static-generation-bailout'
import { DynamicServerError } from '../../../client/components/hooks-server-context'
import { InvariantError } from '../../../shared/lib/invariant-error'
import { ResponseCookies } from '../../web/spec-extension/cookies'

const EMPTY_IMPLICIT_TAGS = {
  tags: [],
  expirationsByCacheKind: new Map(),
}

// Deterministic Mulberry32 PRNG for reproducible fuzz tests.
function createRng(seed: number) {
  let state = seed >>> 0
  return {
    next(): number {
      state = (state + 0x6d2b79f5) >>> 0
      let t = Math.imul(state ^ (state >>> 15), 1 | state)
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296
    },
    int(maxExclusive: number): number {
      return Math.floor(this.next() * maxExclusive)
    },
    bool(probability = 0.5): boolean {
      return this.next() < probability
    },
    pick<T>(items: readonly T[]): T {
      return items[this.int(items.length)]
    },
  }
}

function createTestContext(
  overrides: {
    params?: Record<string, string | string[] | undefined>
    cacheComponents?: boolean
    waitUntil?: (promise: Promise<unknown>) => void
    onClose?: (callback: () => void) => void
  } = {}
): AppRouteRouteHandlerContext {
  return {
    params: overrides.params,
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
      cacheComponents: overrides.cacheComponents ?? false,
      validationLevel: 'warning',
      experimental: {
        authInterrupts: false,
        useCacheTimeout: 0,
        durableUseCacheEntries: false,
      },
      onClose: overrides.onClose ?? (() => {}),
      waitUntil: overrides.waitUntil,
      onAfterTaskError: undefined,
    },
    sharedContext: {
      buildId: 'test-build',
      deploymentId: 'test-deployment',
    },
  }
}

function createModule(
  userland:
    | Partial<AppRouteUserlandModule>
    | (() =>
        | Partial<AppRouteUserlandModule>
        | Promise<Partial<AppRouteUserlandModule>>),
  options: {
    page?: string
    pathname?: string
    nextConfigOutput?: 'export' | 'standalone'
    getUserland?: () =>
      | Partial<AppRouteUserlandModule>
      | Promise<Partial<AppRouteUserlandModule>>
  } = {}
): AppRouteRouteModule {
  return new AppRouteRouteModule({
    definition: {
      kind: RouteKind.APP_ROUTE,
      page: options.page ?? '/api/test/route',
      pathname: options.pathname ?? '/api/test',
      filename: 'route.ts',
      bundlePath: 'app/api/test/route',
    },
    distDir: '.next',
    relativeProjectDir: '',
    resolvedPagePath: '/app/api/test/route.ts',
    nextConfigOutput: options.nextConfigOutput,
    userland:
      typeof userland === 'function'
        ? () =>
            userland() as
              | AppRouteUserlandModule
              | Promise<AppRouteUserlandModule>
        : () => userland as AppRouteUserlandModule,
    getUserland: options.getUserland
      ? () => options.getUserland!() as unknown as AppRouteUserlandModule
      : undefined,
  })
}

function createStore(headers: Headers | IncomingHttpHeaders): RequestStore {
  return createRequestStore({
    phase: 'action',
    headers,
    onUpdateCookies: undefined,
    url: { pathname: '/api/test' },
    rootParams: {},
    implicitTags: EMPTY_IMPLICIT_TAGS,
    resumeDataCache: null,
    previewProps: {
      previewModeId: 'test-id',
      previewModeSigningKey: 'test-signing-key',
      previewModeEncryptionKey: 'test-encryption-key',
    },
    isHmrRefresh: false,
    serverComponentsHmrCache: undefined,
    hmrRefreshHash: undefined,
    stagedFallbackParams: null,
  })
}

function createWorkUnitStoreForType(
  storeType: WorkUnitStore['type']
): WorkUnitStore {
  switch (storeType) {
    case 'request':
      return createStore(new Headers())
    case 'build-time-generator':
      return {
        type: 'build-time-generator',
        phase: 'render',
        functionName: 'generateStaticParams',
        rootParams: {},
        implicitTags: EMPTY_IMPLICIT_TAGS,
      }
    case 'cache':
    case 'private-cache':
      return {
        type: storeType,
        phase: 'render',
        implicitTags: EMPTY_IMPLICIT_TAGS,
        revalidate: INFINITE_CACHE,
        expire: INFINITE_CACHE,
        stale: INFINITE_CACHE,
        explicitRevalidate: undefined,
        explicitExpire: undefined,
        explicitStale: undefined,
        tags: null,
        hmrRefreshHash: undefined,
        isHmrRefresh: false,
        serverComponentsHmrCache: undefined,
        forceRevalidate: false,
        draftMode: undefined,
        rootParams: {},
        readRootParamNames: new Set(),
        pendingNestedCacheMetadata: new Set(),
        consumerWillServerCache: true,
      } as unknown as WorkUnitStore
    case 'unstable-cache':
      return {
        type: 'unstable-cache',
        phase: 'render',
        rootParams: undefined,
        consumerWillServerCache: false,
        draftMode: undefined,
        implicitTags: EMPTY_IMPLICIT_TAGS,
      }
    case 'prerender': {
      const controller = new AbortController()
      return {
        type: 'prerender',
        phase: 'action',
        rootParams: {},
        fallbackRouteParams: null,
        implicitTags: EMPTY_IMPLICIT_TAGS,
        renderSignal: controller.signal,
        controller,
        stagedRendering: null,
        cacheSignal: null,
        dynamicTracking: createDynamicTrackingState(undefined),
        revalidate: INFINITE_CACHE,
        expire: INFINITE_CACHE,
        stale: INFINITE_CACHE,
        tags: [],
        resumeDataCache: createPrerenderResumeDataCache(),
        hmrRefreshHash: undefined,
        varyParamsAccumulator: null,
        ensureStaticLevel: null,
        prerenderDataTracking: null,
        isFallbackUpgradeable: false,
      }
    }
    case 'prerender-legacy':
      return {
        type: 'prerender-legacy',
        phase: 'action',
        rootParams: {},
        implicitTags: EMPTY_IMPLICIT_TAGS,
        revalidate: INFINITE_CACHE,
        expire: INFINITE_CACHE,
        stale: INFINITE_CACHE,
        tags: [],
      }
    case 'prerender-client':
      return { type: 'prerender-client' } as unknown as WorkUnitStore
    case 'validation-client':
      return { type: 'validation-client' } as unknown as WorkUnitStore
    case 'prerender-runtime':
      return { type: 'prerender-runtime' } as unknown as WorkUnitStore
    default:
      storeType satisfies never
      throw new Error(`Unhandled work unit store type: ${String(storeType)}`)
  }
}

const REQUEST_DYNAMIC_PROPS = [
  'headers',
  'cookies',
  'url',
  'body',
  'blob',
  'json',
  'text',
  'arrayBuffer',
  'formData',
] as const

const NEXT_URL_DYNAMIC_PROPS = [
  'search',
  'searchParams',
  'url',
  'href',
  'toJSON',
  'toString',
  'origin',
] as const

const COOKIE_NAMES = [
  'a',
  'b',
  'session',
  'token',
  'pref',
  'x-1',
  '__Host-id',
  'mw',
] as const

const COOKIE_VALUES = [
  '',
  '1',
  'abc',
  'hello%20world',
  'a=b=c',
  'val_with-dots.123',
] as const

const COOKIE_PATHS = ['/', '/api', '/app/sub'] as const

const RESPONSE_STATUSES = [
  200, 201, 202, 204, 205, 301, 302, 304, 307, 400, 404, 418, 500,
] as const

const NULL_BODY_STATUSES = new Set([204, 205, 304])

describe('getAccessedMutableCookies', () => {
  it('returns undefined when mutableCookies was never accessed', () => {
    const store = createStore(new Headers({ cookie: 'a=1' }))
    expect(getAccessedMutableCookies(store)).toBeUndefined()
  })

  it('stays undefined when only headers or read-only cookies are accessed', () => {
    const store = createStore(new Headers({ cookie: 'a=1', 'x-test': 'yes' }))
    expect(store.headers.get('x-test')).toBe('yes')
    expect(store.cookies.get('a')?.value).toBe('1')
    expect(getAccessedMutableCookies(store)).toBeUndefined()
  })

  it('returns mutableCookies once accessed via mutableCookies, userspaceMutableCookies, draftMode, or synchronizeMutableCookies', () => {
    const directStore = createStore(new Headers({ cookie: 'a=1' }))
    const mutable = directStore.mutableCookies
    expect(getAccessedMutableCookies(directStore)).toBe(mutable)

    const userspaceStore = createStore(new Headers({ cookie: 'a=1' }))
    void userspaceStore.userspaceMutableCookies
    expect(getAccessedMutableCookies(userspaceStore)).toBe(
      userspaceStore.mutableCookies
    )

    const draftModeStore = createStore(new Headers({ cookie: 'a=1' }))
    void draftModeStore.draftMode.isEnabled
    expect(getAccessedMutableCookies(draftModeStore)).toBe(
      draftModeStore.mutableCookies
    )

    const syncStore = createStore(new Headers({ cookie: 'a=1' }))
    synchronizeMutableCookies(syncStore)
    expect(getAccessedMutableCookies(syncStore)).toBe(syncStore.mutableCookies)
  })

  it('materializes mutableCookies when x-middleware-set-cookie is present', () => {
    const store = createStore({ 'x-middleware-set-cookie': 'mw=1; Path=/' })
    const mutable = getAccessedMutableCookies(store)
    expect(mutable).toBeDefined()
    expect(mutable?.get('mw')?.value).toBe('1')
    // Subsequent calls return the same cached instance.
    expect(getAccessedMutableCookies(store)).toBe(mutable)
  })

  it('materializes multiple middleware cookies including commas inside Expires attributes and null-prototype headers', () => {
    const headers: IncomingHttpHeaders = Object.create(null)
    headers['x-middleware-set-cookie'] =
      'mw1=v1; Path=/; Expires=Thu, 01 Jan 2099 00:00:00 GMT, mw2=v2; Path=/api; HttpOnly'
    const store = createStore(headers)
    const mutable = getAccessedMutableCookies(store)
    expect(mutable).toBeDefined()
    expect(mutable?.get('mw1')?.value).toBe('v1')
    expect(mutable?.get('mw2')?.value).toBe('v2')
    expect(getModifiedCookieValues(mutable!).map((c) => c.name)).toEqual([
      'mw1',
      'mw2',
    ])
  })

  it('reflects x-middleware-set-cookie added to IncomingHttpHeaders after store creation', () => {
    const headers: IncomingHttpHeaders = { cookie: 'a=1' }
    const store = createStore(headers)
    expect(getAccessedMutableCookies(store)).toBeUndefined()

    headers['x-middleware-set-cookie'] = 'late=1; Path=/'
    const mutable = getAccessedMutableCookies(store)
    expect(mutable).toBeDefined()
    expect(mutable?.get('late')?.value).toBe('1')
  })

  it('returns undefined when x-middleware-set-cookie is empty or non-string', () => {
    const emptyStore = createStore({ 'x-middleware-set-cookie': '' })
    expect(getAccessedMutableCookies(emptyStore)).toBeUndefined()

    const arrayStore = createStore({
      'x-middleware-set-cookie': ['mw=1; Path=/'],
    })
    expect(getAccessedMutableCookies(arrayStore)).toBeUndefined()
  })

  it('falls back to store.mutableCookies for stores not created via createRequestStore', () => {
    const mockCookies = new ResponseCookies(new Headers())
    const mockStore = {
      type: 'request',
      phase: 'action',
      mutableCookies: mockCookies,
    } as unknown as RequestStore

    expect(getAccessedMutableCookies(mockStore)).toBe(mockCookies)
  })

  it('matches unconditional appendMutableCookies across 200 fuzzed header and mutation sequences', () => {
    const rng = createRng(10363801)

    for (let i = 0; i < 200; i++) {
      const useWebHeaders = rng.bool(0.4)
      const incomingCount = rng.int(4)
      const cookieHeader = Array.from(
        { length: incomingCount },
        () => `${rng.pick(COOKIE_NAMES)}=${rng.pick(COOKIE_VALUES)}`
      ).join('; ')

      const mwKind = rng.pick([
        'none',
        'single',
        'multi-with-expires',
        'empty-string',
        'array',
        'added-after-create',
        'deleted-after-create',
      ] as const)

      const mwVal =
        mwKind === 'single'
          ? `mw=${rng.pick(COOKIE_VALUES)}; Path=/`
          : mwKind === 'multi-with-expires'
            ? 'mw1=v1; Path=/; Expires=Thu, 01 Jan 2099 00:00:00 GMT, mw2=v2; Path=/api; HttpOnly'
            : mwKind === 'empty-string'
              ? ''
              : mwKind === 'array'
                ? ['mw=1; Path=/']
                : mwKind === 'deleted-after-create'
                  ? 'mw=temp; Path=/'
                  : undefined

      const makeHeaders = (): Headers | IncomingHttpHeaders => {
        if (useWebHeaders) {
          const h = new Headers()
          if (cookieHeader) h.set('cookie', cookieHeader)
          if (typeof mwVal === 'string') h.set('x-middleware-set-cookie', mwVal)
          return h
        }
        const h: IncomingHttpHeaders = {}
        if (cookieHeader) h['cookie'] = cookieHeader
        if (mwVal !== undefined) h['x-middleware-set-cookie'] = mwVal
        return h
      }

      const hOpt = makeHeaders()
      const hRef = makeHeaders()
      const storeOpt = createStore(hOpt)
      const storeRef = createStore(hRef)

      if (!useWebHeaders && mwKind === 'added-after-create') {
        ;(hOpt as IncomingHttpHeaders)['x-middleware-set-cookie'] =
          'late=1; Path=/'
        ;(hRef as IncomingHttpHeaders)['x-middleware-set-cookie'] =
          'late=1; Path=/'
      } else if (!useWebHeaders && mwKind === 'deleted-after-create') {
        delete (hOpt as IncomingHttpHeaders)['x-middleware-set-cookie']
        delete (hRef as IncomingHttpHeaders)['x-middleware-set-cookie']
      }

      const actionMode = rng.pick([
        'none',
        'read-headers',
        'read-cookies',
        'read-mutable',
        'read-userspace',
        'read-draftmode',
        'mutate-direct',
        'mutate-userspace',
        'draftmode-enable',
        'draftmode-disable',
        'sync-mutable',
      ] as const)

      const ops: Array<
        | {
            type: 'set'
            name: string
            value: string
            path: string
            httpOnly: boolean
          }
        | { type: 'delete-str'; name: string }
        | { type: 'delete-obj'; name: string; path: string }
      > = []
      if (actionMode === 'mutate-direct' || actionMode === 'mutate-userspace') {
        const count = 1 + rng.int(5)
        for (let k = 0; k < count; k++) {
          const kind = rng.pick(['set', 'delete-str', 'delete-obj'] as const)
          if (kind === 'set') {
            ops.push({
              type: 'set',
              name: rng.pick(COOKIE_NAMES),
              value: rng.pick(COOKIE_VALUES),
              path: rng.pick(COOKIE_PATHS),
              httpOnly: rng.bool(),
            })
          } else if (kind === 'delete-str') {
            ops.push({ type: 'delete-str', name: rng.pick(COOKIE_NAMES) })
          } else {
            ops.push({
              type: 'delete-obj',
              name: rng.pick(COOKIE_NAMES),
              path: rng.pick(COOKIE_PATHS),
            })
          }
        }
      }

      const apply = (store: RequestStore) => {
        switch (actionMode) {
          case 'none':
            break
          case 'read-headers':
            void store.headers.get('cookie')
            break
          case 'read-cookies':
            void store.cookies.getAll()
            break
          case 'read-mutable':
            void store.mutableCookies.getAll()
            break
          case 'read-userspace':
            void store.userspaceMutableCookies.getAll()
            break
          case 'read-draftmode':
            void store.draftMode.isEnabled
            break
          case 'mutate-direct':
          case 'mutate-userspace': {
            const target =
              actionMode === 'mutate-direct'
                ? store.mutableCookies
                : store.userspaceMutableCookies
            for (const op of ops) {
              if (op.type === 'set') {
                target.set(op.name, op.value, {
                  path: op.path,
                  httpOnly: op.httpOnly,
                })
              } else if (op.type === 'delete-str') {
                target.delete(op.name)
              } else {
                target.delete({ name: op.name, path: op.path })
              }
            }
            break
          }
          case 'draftmode-enable':
            store.draftMode.enable()
            break
          case 'draftmode-disable':
            store.draftMode.disable()
            break
          case 'sync-mutable':
            synchronizeMutableCookies(store)
            break
        }
      }

      apply(storeOpt)
      apply(storeRef)

      const baseHeaders = new Headers({ 'x-test': '1' })
      if (rng.bool(0.35)) {
        baseHeaders.append(
          'set-cookie',
          `${rng.pick(COOKIE_NAMES)}=from-res; Path=/`
        )
      }

      const refHeaders = new Headers(baseHeaders)
      const refAppended = appendMutableCookies(
        refHeaders,
        storeRef.mutableCookies
      )

      const optHeaders = new Headers(baseHeaders)
      const optMutable = getAccessedMutableCookies(storeOpt)
      let optAppended = false
      if (optMutable && getModifiedCookieValues(optMutable).length > 0) {
        optAppended = appendMutableCookies(optHeaders, optMutable)
      }

      expect(optAppended).toBe(refAppended)
      expect(optHeaders.getSetCookie()).toEqual(refHeaders.getSetCookie())
    }
  })
})

describe('AppRouteRouteModule hot path: cookies and response finalization', () => {
  it('returns the exact Response instance without cloning headers when cookies are untouched', async () => {
    const originalResponse = new Response(JSON.stringify({ ok: true }), {
      status: 200,
      headers: { 'content-type': 'application/json', 'x-custom': '1' },
    })

    let observedStoreType: string | undefined
    let accessedMutableBeforeReturn: ResponseCookies | undefined
    const routeModule = createModule({
      GET: async (req) => {
        const store = workUnitAsyncStorage.getStore()
        observedStoreType = store?.type
        if (store?.type === 'request') {
          accessedMutableBeforeReturn = getAccessedMutableCookies(store)
        }
        expect(req.headers.get('x-req')).toBe('hello')
        expect((await nextHeaders()).get('x-req')).toBe('hello')
        return originalResponse
      },
    })

    const req = new NextRequest('http://localhost/api/test', {
      headers: { 'x-req': 'hello', cookie: 'session=abc' },
    })
    const res = await routeModule.handle(req, createTestContext())

    expect(observedStoreType).toBe('request')
    expect(accessedMutableBeforeReturn).toBeUndefined()
    expect(res).toBe(originalResponse)
    expect(res.headers.get('x-custom')).toBe('1')
  })

  it('returns the exact Response instance when cookies or draftMode are only read, not mutated', async () => {
    const originalResponse = new Response('ok', { status: 200 })
    const routeModule = createModule({
      GET: async () => {
        const cookieStore = await cookies()
        expect(cookieStore.get('session')?.value).toBe('abc')
        const dm = await draftMode()
        expect(dm.isEnabled).toBe(false)
        return originalResponse
      },
    })

    const req = new NextRequest('http://localhost/api/test', {
      headers: { cookie: 'session=abc' },
    })
    const res = await routeModule.handle(req, createTestContext())

    expect(res).toBe(originalResponse)
  })

  it('merges mutated cookies from cookies() and draftMode(), letting response Set-Cookie take precedence', async () => {
    const routeModule = createModule({
      GET: async () => {
        const cookieStore = await cookies()
        cookieStore.set('token', 'from-store', { httpOnly: true, path: '/api' })
        cookieStore.set('shared', 'from-store')
        cookieStore.delete('removed')
        ;(await draftMode()).enable()

        const response = NextResponse.json(
          { ok: true },
          {
            status: 201,
            statusText: 'Created Custom',
            headers: { 'x-custom': '1' },
          }
        )
        response.cookies.set('shared', 'from-response')
        response.cookies.set('only-res', 'yes')
        return response
      },
    })

    const req = new NextRequest('http://localhost/api/test', {
      headers: { cookie: 'removed=old' },
    })
    const res = await routeModule.handle(req, createTestContext())

    expect(res.status).toBe(201)
    expect(res.statusText).toBe('Created Custom')
    expect(res.headers.get('x-custom')).toBe('1')
    const setCookies = res.headers.getSetCookie()
    expect(setCookies).toEqual(
      expect.arrayContaining([
        expect.stringContaining('token=from-store; Path=/api; HttpOnly'),
        expect.stringContaining('shared=from-response'),
        expect.stringContaining('only-res=yes'),
        expect.stringContaining(
          'removed=; Path=/; Expires=Thu, 01 Jan 1970 00:00:00 GMT'
        ),
        expect.stringContaining('__prerender_bypass=test-id'),
      ])
    )
    expect(setCookies.some((c) => c.includes('shared=from-store'))).toBe(false)
  })

  it('merges mutated cookies onto null-body (204), immutable-header (Response.redirect), and streaming responses', async () => {
    const nullBodyModule = createModule({
      DELETE: async () => {
        ;(await cookies()).delete('never-existed')
        return new Response(null, { status: 204 })
      },
    })
    const nullRes = await nullBodyModule.handle(
      new NextRequest('http://localhost/api/test', { method: 'DELETE' }),
      createTestContext()
    )
    expect(nullRes.status).toBe(204)
    expect(nullRes.body).toBeNull()
    expect(nullRes.headers.get('set-cookie')).toContain('never-existed=;')

    const immutableRedirectModule = createModule({
      GET: async () => {
        ;(await cookies()).set('redir', '1')
        return Response.redirect('https://example.com/dest', 302)
      },
    })
    const redirRes = await immutableRedirectModule.handle(
      new NextRequest('http://localhost/api/test'),
      createTestContext()
    )
    expect(redirRes.status).toBe(302)
    expect(redirRes.headers.get('location')).toBe('https://example.com/dest')
    expect(redirRes.headers.get('set-cookie')).toContain('redir=1')

    const streamModule = createModule({
      GET: async () => {
        ;(await cookies()).set('stream', 'ok')
        const body = new ReadableStream({
          start(controller) {
            controller.enqueue(new TextEncoder().encode('streamed-payload'))
            controller.close()
          },
        })
        return new Response(body, { status: 200 })
      },
    })
    const streamRes = await streamModule.handle(
      new NextRequest('http://localhost/api/test'),
      createTestContext()
    )
    expect(streamRes.headers.get('set-cookie')).toContain('stream=ok')
    expect(await streamRes.text()).toBe('streamed-payload')
  })

  it('preserves mutated cookies and draftMode on redirect() and permanentRedirect(), respecting action 303 status', async () => {
    const redirectModule = createModule({
      POST: async (req) => {
        if (req.nextUrl.searchParams.get('mutate') === '1') {
          ;(await cookies()).set('flash', 'done')
        }
        if (req.nextUrl.searchParams.get('draft') === '1') {
          ;(await draftMode()).enable()
        }
        if (req.nextUrl.searchParams.get('perm') === '1') {
          permanentRedirect('/perm')
        }
        redirect('/after')
      },
    })

    // Untouched redirect
    const plainRes = await redirectModule.handle(
      new NextRequest('http://localhost/api/test', { method: 'POST' }),
      createTestContext()
    )
    expect(plainRes.status).toBe(307)
    expect(plainRes.headers.get('location')).toBe('/after')
    expect(plainRes.headers.getSetCookie()).toEqual([])

    // Mutated cookies + draftMode on redirect
    const mutatedRes = await redirectModule.handle(
      new NextRequest('http://localhost/api/test?mutate=1&draft=1', {
        method: 'POST',
      }),
      createTestContext()
    )
    expect(mutatedRes.status).toBe(307)
    expect(mutatedRes.headers.get('location')).toBe('/after')
    expect(mutatedRes.headers.getSetCookie()).toEqual(
      expect.arrayContaining([
        expect.stringContaining('flash=done'),
        expect.stringContaining('__prerender_bypass=test-id'),
      ])
    )

    // Permanent redirect
    const permRes = await redirectModule.handle(
      new NextRequest('http://localhost/api/test?mutate=1&perm=1', {
        method: 'POST',
      }),
      createTestContext()
    )
    expect(permRes.status).toBe(308)
    expect(permRes.headers.get('location')).toBe('/perm')
    expect(permRes.headers.get('set-cookie')).toContain('flash=done')

    // Action request uses 303 See Other
    const actionRes = await redirectModule.handle(
      new NextRequest('http://localhost/api/test?mutate=1', {
        method: 'POST',
        headers: { 'next-action': 'action-123' },
      }),
      createTestContext()
    )
    expect(actionRes.status).toBe(303)
    expect(actionRes.headers.get('location')).toBe('/after')
    expect(actionRes.headers.get('set-cookie')).toContain('flash=done')
  })

  it('handles notFound(), invalid returns, NextResponse.next()/rewrite(), and handler errors', async () => {
    const notFoundMod = createModule({
      GET: () => {
        notFound()
      },
    })
    const nfRes = await notFoundMod.handle(
      new NextRequest('http://localhost/api/test'),
      createTestContext()
    )
    expect(nfRes.status).toBe(404)

    for (const badReturn of [undefined, null, 'text', 42, {}]) {
      const badMod = createModule({ GET: () => badReturn })
      await expect(
        badMod.handle(
          new NextRequest('http://localhost/api/test'),
          createTestContext()
        )
      ).rejects.toThrow(/No response is returned from route handler/)
    }

    const nextMod = createModule({ GET: () => NextResponse.next() })
    await expect(
      nextMod.handle(
        new NextRequest('http://localhost/api/test'),
        createTestContext()
      )
    ).rejects.toThrow(/NextResponse\.next\(\) was used/)

    const rewriteMod = createModule({
      GET: () => NextResponse.rewrite('http://localhost/other'),
    })
    await expect(
      rewriteMod.handle(
        new NextRequest('http://localhost/api/test'),
        createTestContext()
      )
    ).rejects.toThrow(/NextResponse\.rewrite\(\) was used/)

    const syncThrowMod = createModule({
      GET: () => {
        throw new Error('sync-boom')
      },
    })
    await expect(
      syncThrowMod.handle(
        new NextRequest('http://localhost/api/test'),
        createTestContext()
      )
    ).rejects.toThrow('sync-boom')
  })

  it('fuzzes 150 randomized end-to-end handle() cookie, draftMode, response, and redirect combinations', async () => {
    const rng = createRng(10363802)

    for (let i = 0; i < 150; i++) {
      const cookieHeader = Array.from(
        { length: rng.int(4) },
        () => `${rng.pick(COOKIE_NAMES)}=${rng.pick(COOKIE_VALUES)}`
      ).join('; ')

      const scenario = rng.pick([
        'untouched',
        'read-cookies',
        'read-headers',
        'read-draftmode',
        'mutate-cookies',
        'set-then-delete',
        'draftmode-enable',
        'draftmode-disable',
        'redirect-untouched',
        'redirect-mutated',
        'permanent-redirect',
        'sync-handler',
      ] as const)

      const isAction = rng.bool(0.3)
      const responseKind = rng.pick([
        'plain',
        'null-body',
        'next-response',
        'immutable-redirect',
        'stream',
      ] as const)
      const status =
        responseKind === 'null-body'
          ? rng.pick([204, 205, 304] as const)
          : rng.pick(RESPONSE_STATUSES)

      const mutations: Array<
        { op: 'set'; name: string; value: string } | { op: 'del'; name: string }
      > = []
      if (
        scenario === 'mutate-cookies' ||
        scenario === 'redirect-mutated' ||
        scenario === 'permanent-redirect'
      ) {
        const count = 1 + rng.int(4)
        for (let m = 0; m < count; m++) {
          if (rng.bool(0.65)) {
            mutations.push({
              op: 'set',
              name: rng.pick(COOKIE_NAMES),
              value: rng.pick(COOKIE_VALUES),
            })
          } else {
            mutations.push({ op: 'del', name: rng.pick(COOKIE_NAMES) })
          }
        }
      }

      let originalResponse: Response | undefined
      let accessedBeforeReturn: ResponseCookies | undefined

      const buildResponse = (): Response => {
        if (responseKind === 'immutable-redirect') {
          originalResponse = Response.redirect('https://example.com/r', 302)
        } else if (responseKind === 'next-response') {
          const nr = NextResponse.json({ iter: i })
          if (rng.bool(0.5)) nr.cookies.set('a', 'res-override')
          originalResponse = nr
        } else if (responseKind === 'stream') {
          const body = new ReadableStream({
            start(controller) {
              controller.enqueue(new TextEncoder().encode(`chunk-${i}`))
              controller.close()
            },
          })
          originalResponse = new Response(
            NULL_BODY_STATUSES.has(status) ? null : body,
            { status, headers: { 'x-iter': String(i) } }
          )
        } else {
          originalResponse = new Response(
            NULL_BODY_STATUSES.has(status) ? null : `body-${i}`,
            { status, headers: { 'x-iter': String(i) } }
          )
        }
        return originalResponse
      }

      const routeModule = createModule({
        POST:
          scenario === 'sync-handler'
            ? () => buildResponse()
            : async () => {
                const store = workUnitAsyncStorage.getStore()
                if (scenario === 'read-cookies') {
                  void (await cookies()).getAll()
                } else if (scenario === 'read-headers') {
                  void (await nextHeaders()).get('x-req')
                } else if (scenario === 'read-draftmode') {
                  void (await draftMode()).isEnabled
                } else if (scenario === 'mutate-cookies') {
                  const c = await cookies()
                  for (const m of mutations) {
                    if (m.op === 'set') c.set(m.name, m.value)
                    else c.delete(m.name)
                  }
                } else if (scenario === 'set-then-delete') {
                  const c = await cookies()
                  c.set('ephemeral', '1')
                  c.delete('ephemeral')
                } else if (scenario === 'draftmode-enable') {
                  ;(await draftMode()).enable()
                } else if (scenario === 'draftmode-disable') {
                  ;(await draftMode()).disable()
                } else if (scenario === 'redirect-untouched') {
                  redirect('/dest')
                } else if (scenario === 'redirect-mutated') {
                  const c = await cookies()
                  for (const m of mutations) {
                    if (m.op === 'set') c.set(m.name, m.value)
                    else c.delete(m.name)
                  }
                  redirect('/dest-mutated')
                } else if (scenario === 'permanent-redirect') {
                  const c = await cookies()
                  for (const m of mutations) {
                    if (m.op === 'set') c.set(m.name, m.value)
                    else c.delete(m.name)
                  }
                  permanentRedirect('/perm')
                }

                if (store?.type === 'request') {
                  accessedBeforeReturn = getAccessedMutableCookies(store)
                }
                return buildResponse()
              },
      })

      const reqHeaders: Record<string, string> = { 'x-req': `r-${i}` }
      if (cookieHeader) reqHeaders['cookie'] = cookieHeader
      if (isAction) reqHeaders['next-action'] = 'action-id'

      const res = await routeModule.handle(
        new NextRequest('http://localhost/api/test', {
          method: 'POST',
          headers: reqHeaders,
        }),
        createTestContext()
      )

      if (
        scenario === 'untouched' ||
        scenario === 'read-headers' ||
        scenario === 'sync-handler'
      ) {
        if (scenario !== 'sync-handler') {
          expect(accessedBeforeReturn).toBeUndefined()
        }
        expect(res).toBe(originalResponse)
      } else if (scenario === 'read-cookies' || scenario === 'read-draftmode') {
        expect(accessedBeforeReturn).toBeDefined()
        expect(res).toBe(originalResponse)
      } else if (
        scenario === 'mutate-cookies' ||
        scenario === 'set-then-delete' ||
        scenario === 'draftmode-enable' ||
        scenario === 'draftmode-disable'
      ) {
        expect(res).not.toBe(originalResponse)
        expect(res.status).toBe(originalResponse!.status)
        expect(res.headers.getSetCookie().length).toBeGreaterThan(0)
        if (responseKind === 'stream' && !NULL_BODY_STATUSES.has(status)) {
          expect(await res.text()).toBe(`chunk-${i}`)
        }
      } else if (scenario === 'redirect-untouched') {
        expect(res.status).toBe(isAction ? 303 : 307)
        expect(res.headers.getSetCookie()).toEqual([])
      } else if (scenario === 'redirect-mutated') {
        expect(res.status).toBe(isAction ? 303 : 307)
        expect(res.headers.getSetCookie().length).toBeGreaterThan(0)
      } else if (scenario === 'permanent-redirect') {
        expect(res.status).toBe(isAction ? 303 : 308)
        expect(res.headers.getSetCookie().length).toBeGreaterThan(0)
      }
    }
  })
})

describe('AppRouteRouteModule request proxy and trackDynamic', () => {
  it('supports request/nextUrl methods, body cloning, and cached clone functions in request scope', async () => {
    const routeModule = createModule({
      POST: async (req) => {
        const cloned = req.clone()
        const bodyText = await req.text()
        const clonedJson = await cloned.json()
        const clonedUrl1 = req.nextUrl.clone()
        const clonedUrl2 = req.nextUrl.clone()
        const firstNextUrl = req.nextUrl
        const secondNextUrl = req.nextUrl
        const firstCloneFn = req.clone
        const secondCloneFn = req.clone
        const firstUrlCloneFn = req.nextUrl.clone
        const secondUrlCloneFn = req.nextUrl.clone

        return Response.json({
          bodyText,
          clonedJson,
          urlString: `${req.nextUrl}`,
          urlJson: JSON.stringify(req.nextUrl),
          origin: req.nextUrl.origin,
          pathname: req.nextUrl.pathname,
          clonedSearch: clonedUrl1.searchParams.get('k'),
          distinctClonedUrls: clonedUrl1 !== clonedUrl2,
          sameNextUrlProxy: firstNextUrl === secondNextUrl,
          sameCloneFn: firstCloneFn === secondCloneFn,
          sameUrlCloneFn: firstUrlCloneFn === secondUrlCloneFn,
        })
      },
    })

    const req = new NextRequest('http://localhost/api/test?k=v', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ hello: 'world' }),
    })
    const res = await routeModule.handle(req, createTestContext())

    expect(await res.json()).toEqual({
      bodyText: '{"hello":"world"}',
      clonedJson: { hello: 'world' },
      urlString: 'http://localhost/api/test?k=v',
      urlJson: '"http://localhost/api/test?k=v"',
      origin: 'http://localhost',
      pathname: '/api/test',
      clonedSearch: 'v',
      distinctClonedUrls: true,
      sameNextUrlProxy: true,
      sameCloneFn: true,
      sameUrlCloneFn: true,
    })
  })

  it('allows non-dynamic properties (method, nextUrl.pathname) inside cache and prerender scopes', async () => {
    for (const storeType of [
      'cache',
      'private-cache',
      'unstable-cache',
      'prerender',
      'prerender-legacy',
    ] as const) {
      const routeModule = createModule({
        GET: async (req) => {
          const observed = workUnitAsyncStorage.run(
            createWorkUnitStoreForType(storeType),
            () => ({
              method: req.method,
              pathname: req.nextUrl.pathname,
            })
          )
          return Response.json(observed)
        },
      })
      const res = await routeModule.handle(
        new NextRequest('http://localhost/api/test?a=1'),
        createTestContext()
      )
      expect(await res.json()).toEqual({
        method: 'GET',
        pathname: '/api/test',
      })
    }
  })

  it('enforces trackDynamic for every proxied request and nextUrl property across all WorkUnitStore types and clone depths', async () => {
    const storeTypes: Array<WorkUnitStore['type'] | undefined> = [
      undefined,
      'request',
      'build-time-generator',
      'cache',
      'private-cache',
      'unstable-cache',
      'prerender',
      'prerender-legacy',
      'prerender-client',
      'validation-client',
      'prerender-runtime',
    ]

    for (const storeType of storeTypes) {
      for (const cloneDepth of [0, 1, 2]) {
        for (const prop of REQUEST_DYNAMIC_PROPS) {
          const ctx = createTestContext()
          let legacyStore: WorkUnitStore | undefined
          const routeModule = createModule(
            {
              GET: async (req) => {
                let target: NextRequest = req
                for (let d = 0; d < cloneDepth; d++) {
                  target = target.clone() as NextRequest
                }
                const read = () => {
                  void (target as unknown as Record<string, unknown>)[prop]
                }
                if (storeType === undefined) {
                  workUnitAsyncStorage.exit(read)
                } else {
                  const wu = createWorkUnitStoreForType(storeType)
                  if (storeType === 'prerender-legacy') legacyStore = wu
                  workUnitAsyncStorage.run(wu, read)
                }
                return new Response('ok')
              },
            },
            { page: '/api/proxied/route', pathname: '/api/proxied' }
          )

          const req = new NextRequest('http://localhost/api/proxied?x=1', {
            headers: { 'x-a': '1', cookie: 'c=1' },
          })

          if (
            storeType === undefined ||
            storeType === 'request' ||
            storeType === 'build-time-generator'
          ) {
            const res = await routeModule.handle(req, ctx)
            expect(res.status).toBe(200)
          } else if (storeType === 'cache' || storeType === 'private-cache') {
            await expect(routeModule.handle(req, ctx)).rejects.toThrow(
              new RegExp(
                `Route "/api/proxied": \`request\\.${prop}\`.*use cache`
              )
            )
          } else if (storeType === 'unstable-cache') {
            await expect(routeModule.handle(req, ctx)).rejects.toThrow(
              new RegExp(
                `Route "/api/proxied": \`request\\.${prop}\`.*unstable_cache`
              )
            )
          } else if (storeType === 'prerender') {
            await expect(routeModule.handle(req, ctx)).rejects.toThrow(
              new RegExp(`Route /api/proxied .*request\\.${prop}`)
            )
          } else if (storeType === 'prerender-legacy') {
            await expect(routeModule.handle(req, ctx)).rejects.toThrow(
              DynamicServerError
            )
            expect(
              legacyStore?.type === 'prerender-legacy' && legacyStore.revalidate
            ).toBe(0)
            expect(ctx.renderOpts.store?.dynamicUsageDescription).toBe(
              `request.${prop}`
            )
            expect(ctx.renderOpts.store?.dynamicUsageStack).toBeDefined()
          } else {
            await expect(routeModule.handle(req, ctx)).rejects.toThrow(
              InvariantError
            )
          }
        }

        for (const prop of NEXT_URL_DYNAMIC_PROPS) {
          const ctx = createTestContext()
          const routeModule = createModule(
            {
              GET: async (req) => {
                let url = req.nextUrl
                for (let d = 0; d < cloneDepth; d++) {
                  url = url.clone()
                }
                const read = () => {
                  void (url as unknown as Record<string, unknown>)[prop]
                }
                if (storeType === undefined) {
                  workUnitAsyncStorage.exit(read)
                } else {
                  workUnitAsyncStorage.run(
                    createWorkUnitStoreForType(storeType),
                    read
                  )
                }
                return new Response('ok')
              },
            },
            { page: '/api/proxied/route', pathname: '/api/proxied' }
          )

          const req = new NextRequest('http://localhost/api/proxied?x=1')

          if (
            storeType === undefined ||
            storeType === 'request' ||
            storeType === 'build-time-generator'
          ) {
            const res = await routeModule.handle(req, ctx)
            expect(res.status).toBe(200)
          } else if (storeType === 'cache' || storeType === 'private-cache') {
            await expect(routeModule.handle(req, ctx)).rejects.toThrow(
              new RegExp(
                `Route "/api/proxied": \`nextUrl\\.${prop}\`.*use cache`
              )
            )
          } else if (storeType === 'unstable-cache') {
            await expect(routeModule.handle(req, ctx)).rejects.toThrow(
              new RegExp(
                `Route "/api/proxied": \`nextUrl\\.${prop}\`.*unstable_cache`
              )
            )
          } else if (storeType === 'prerender') {
            await expect(routeModule.handle(req, ctx)).rejects.toThrow(
              new RegExp(`Route /api/proxied .*nextUrl\\.${prop}`)
            )
          } else if (storeType === 'prerender-legacy') {
            await expect(routeModule.handle(req, ctx)).rejects.toThrow(
              DynamicServerError
            )
            expect(ctx.renderOpts.store?.dynamicUsageDescription).toBe(
              `nextUrl.${prop}`
            )
          } else {
            await expect(routeModule.handle(req, ctx)).rejects.toThrow(
              InvariantError
            )
          }
        }
      }
    }
  })

  it('handles missing workAsyncStorage gracefully inside restricted work unit scopes', async () => {
    for (const storeType of [
      'cache',
      'private-cache',
      'unstable-cache',
      'prerender',
      'prerender-legacy',
    ] as const) {
      const routeModule = createModule({
        GET: async (req) => {
          workAsyncStorage.exit(() => {
            workUnitAsyncStorage.run(
              createWorkUnitStoreForType(storeType),
              () => {
                void req.headers
              }
            )
          })
          return new Response('ok')
        },
      })
      await expect(
        routeModule.handle(
          new NextRequest('http://localhost/api/test'),
          createTestContext()
        )
      ).rejects.toThrow(/request\.headers/)
    }
  })

  it('isolates 40 concurrent interleaved requests on distinct routes sharing singleton proxy handlers', async () => {
    const rng = createRng(10363803)

    await Promise.all(
      Array.from({ length: 40 }, async (_, idx) => {
        const route = `/api/concurrent-${idx}`
        const shouldFailInCache = idx % 2 === 0
        const prop = rng.pick(REQUEST_DYNAMIC_PROPS)

        const routeModule = createModule(
          {
            GET: async (req) => {
              await new Promise((resolve) => setTimeout(resolve, rng.int(10)))
              if (shouldFailInCache) {
                workUnitAsyncStorage.run(
                  createWorkUnitStoreForType('cache'),
                  () => {
                    void (req as unknown as Record<string, unknown>)[prop]
                  }
                )
              }
              if (idx % 3 === 0) {
                ;(await cookies()).set(`k${idx}`, `v${idx}`)
              }
              return Response.json({
                route: workAsyncStorage.getStore()?.route,
                header: req.headers.get('x-id'),
                query: req.nextUrl.searchParams.get('q'),
                isAppRoute: actionAsyncStorage.getStore()?.isAppRoute,
              })
            },
          },
          { page: `${route}/route`, pathname: route }
        )

        const req = new NextRequest(`http://localhost${route}?q=val-${idx}`, {
          headers: { 'x-id': `id-${idx}` },
        })

        if (shouldFailInCache) {
          await expect(
            routeModule.handle(req, createTestContext())
          ).rejects.toThrow(
            new RegExp(`Route "${route}": \`request\\.${prop}\``)
          )
        } else {
          const res = await routeModule.handle(req, createTestContext())
          expect(await res.json()).toEqual({
            route,
            header: `id-${idx}`,
            query: `val-${idx}`,
            isAppRoute: true,
          })
          if (idx % 3 === 0) {
            expect(res.headers.get('set-cookie')).toContain(`k${idx}=v${idx}`)
          } else {
            expect(res.headers.get('set-cookie')).toBeNull()
          }
        }
      })
    )
  })

  it('preserves dynamic segment modes in prerender() for both legacy and cacheComponents modes', async () => {
    for (const cacheComponents of [false, true]) {
      const staticResponse = new Response('static-ok', { status: 200 })
      const staticMod = createModule({
        revalidate: 60,
        GET: async () => staticResponse,
      })
      const staticCtx = createTestContext({ cacheComponents })
      const staticRes = await staticMod.prerender(
        new NextRequest('http://localhost/api/test'),
        staticCtx
      )
      expect(await staticRes.text()).toBe('static-ok')
      expect(staticCtx.renderOpts.collectedRevalidate).toBe(60)
      if (!cacheComponents) {
        expect(staticRes).toBe(staticResponse)
      }

      const dynamicHeadersMod = createModule({
        GET: async (req) => {
          void req.headers.get('x-foo')
          return new Response('dynamic')
        },
      })
      await expect(
        dynamicHeadersMod.prerender(
          new NextRequest('http://localhost/api/test'),
          createTestContext({ cacheComponents })
        )
      ).rejects.toThrow(DynamicServerError)

      const forceDynamicMod = createModule({
        dynamic: 'force-dynamic',
        GET: async () => new Response('never'),
      })
      await expect(
        forceDynamicMod.prerender(
          new NextRequest('http://localhost/api/test'),
          createTestContext({ cacheComponents })
        )
      ).rejects.toThrow(DynamicServerError)

      const errorModeMod = createModule({
        dynamic: 'error',
        GET: async (req) => {
          void req.nextUrl.searchParams
          return new Response('never')
        },
      })
      await expect(
        errorModeMod.prerender(
          new NextRequest('http://localhost/api/test?a=1'),
          createTestContext({ cacheComponents })
        )
      ).rejects.toThrow(StaticGenBailoutError)

      const forceStaticMod = createModule({
        dynamic: 'force-static',
        GET: async (req) =>
          Response.json({
            header: req.headers.get('x-secret'),
            cookie: req.cookies.get('session')?.value ?? null,
            search: req.nextUrl.search,
          }),
      })
      const fsRes = await forceStaticMod.prerender(
        new NextRequest('http://localhost/api/test?secret=1', {
          headers: { 'x-secret': 'shh', cookie: 'session=top' },
        }),
        createTestContext({ cacheComponents })
      )
      expect(await fsRes.json()).toEqual({
        header: null,
        cookie: null,
        search: '',
      })
    }
  })
})

describe('AppRouteRouteModule userland loading, ALS framing, and patchFetch guard', () => {
  it('loads async userland once across concurrent cold requests and skips ensureUserland on warm requests', async () => {
    let loadCount = 0
    const routeModule = createModule(async () => {
      loadCount++
      await new Promise((resolve) => setTimeout(resolve, 10))
      return {
        GET: (req) => new Response(`ok-${req.nextUrl.searchParams.get('n')}`),
      }
    })
    const ensureSpy = jest.spyOn(routeModule, 'ensureUserland')

    const coldResponses = await Promise.all(
      Array.from({ length: 8 }, (_, n) =>
        routeModule.handle(
          new NextRequest(`http://localhost/api/test?n=${n}`),
          createTestContext()
        )
      )
    )
    expect(loadCount).toBe(1)
    expect(await Promise.all(coldResponses.map((r) => r.text()))).toEqual(
      Array.from({ length: 8 }, (_, n) => `ok-${n}`)
    )

    ensureSpy.mockClear()
    const warmResponse = await routeModule.handle(
      new NextRequest('http://localhost/api/test?n=warm'),
      createTestContext()
    )
    expect(await warmResponse.text()).toBe('ok-warm')
    expect(ensureSpy).not.toHaveBeenCalled()
    expect(loadCount).toBe(1)
  })

  it('keeps failing async userland and output:export validation failures rejected across requests (including with getUserland)', async () => {
    const rejectingMod = createModule(async () => {
      throw new Error('tla-boom')
    })
    await expect(
      rejectingMod.handle(
        new NextRequest('http://localhost/api/test'),
        createTestContext()
      )
    ).rejects.toThrow('tla-boom')
    await expect(
      rejectingMod.handle(
        new NextRequest('http://localhost/api/test'),
        createTestContext()
      )
    ).rejects.toThrow('tla-boom')

    const exportForceDynamicMod = createModule(
      async () => ({
        dynamic: 'force-dynamic',
        GET: () => new Response('should-not-run'),
      }),
      {
        nextConfigOutput: 'export',
        getUserland: () => ({
          dynamic: 'force-dynamic',
          GET: () => new Response('bypassed'),
        }),
      }
    )
    await expect(
      exportForceDynamicMod.handle(
        new NextRequest('http://localhost/api/test'),
        createTestContext()
      )
    ).rejects.toThrow(/cannot be used with "output: export"/)
    await expect(
      exportForceDynamicMod.handle(
        new NextRequest('http://localhost/api/test'),
        createTestContext()
      )
    ).rejects.toThrow(/cannot be used with "output: export"/)

    const exportUnconfiguredGetMod = createModule(
      async () => ({
        GET: () => new Response('should-not-run'),
      }),
      {
        nextConfigOutput: 'export',
        getUserland: () => ({
          GET: () => new Response('bypassed'),
        }),
      }
    )
    await expect(
      exportUnconfiguredGetMod.handle(
        new NextRequest('http://localhost/api/test'),
        createTestContext()
      )
    ).rejects.toThrow(/not configured on route.*with "output: export"/)
  })

  it('picks up live getUserland HMR updates on warm requests and falls back when getUserland returns a Promise', async () => {
    let version = 1
    const routeModule = createModule(
      { GET: () => new Response('initial') },
      {
        getUserland: () => {
          if (version === 1) {
            return { GET: () => new Response('v1') }
          }
          if (version === 2) {
            return {
              dynamic: 'force-static',
              fetchCache: 'force-no-store',
              GET: (req) =>
                new Response(`v2:${req.headers.get('x-secret') ?? 'none'}`),
            }
          }
          return Promise.resolve({ GET: () => new Response('async') })
        },
      }
    )

    const r1 = await routeModule.handle(
      new NextRequest('http://localhost/api/test'),
      createTestContext()
    )
    expect(await r1.text()).toBe('v1')

    version = 2
    const ctx2 = createTestContext()
    const r2 = await routeModule.handle(
      new NextRequest('http://localhost/api/test', {
        headers: { 'x-secret': 'hidden' },
      }),
      ctx2
    )
    expect(await r2.text()).toBe('v2:none')
    expect(ctx2.renderOpts.fetchCache).toBe('force-no-store')

    version = 3
    const r3 = await routeModule.handle(
      new NextRequest('http://localhost/api/test'),
      createTestContext()
    )
    expect(await r3.text()).toBe('initial')
  })

  it('preserves ALS stores across nested handle() calls and after() callbacks without redundant inner ALS framing', async () => {
    const outerStore = createStore(new Headers({ cookie: 'outer=1' }))
    const waitUntilPromises: Promise<unknown>[] = []
    const closeCallbacks: Array<() => void> = []
    let afterObservedPath: string | undefined

    const routeModule = createModule({
      GET: async () => {
        const innerStore = workUnitAsyncStorage.getStore()
        expect(innerStore?.type).toBe('request')
        expect(innerStore).not.toBe(outerStore)
        expect(workAsyncStorage.getStore()?.route).toBe('/api/test')
        expect(actionAsyncStorage.getStore()?.isAppRoute).toBe(true)

        after(() => {
          const store = workUnitAsyncStorage.getStore()
          if (store?.type === 'request') {
            afterObservedPath = store.url.pathname
          }
        })

        return new Response('nested-ok')
      },
    })

    await workUnitAsyncStorage.run(outerStore, async () => {
      const ctx = createTestContext({
        waitUntil: (p) => waitUntilPromises.push(p),
        onClose: (cb) => closeCallbacks.push(cb),
      })
      const res = await routeModule.handle(
        new NextRequest('http://localhost/api/test'),
        ctx
      )
      expect(await res.text()).toBe('nested-ok')
      expect(workUnitAsyncStorage.getStore()).toBe(outerStore)
    })

    for (const cb of closeCallbacks) cb()
    await Promise.all(waitUntilPromises)
    expect(afterObservedPath).toBe('/api/test')
  })

  it('skips patchFetch on warm handle() and prerender() requests once NEXT_PATCH_SYMBOL === true, and patches when !== true', async () => {
    const globalRecord = globalThis as Record<symbol, unknown>
    const previousSymbol = globalRecord[NEXT_PATCH_SYMBOL]
    const previousFetch = globalThis.fetch

    try {
      delete globalRecord[NEXT_PATCH_SYMBOL]
      const initialFetch = jest.fn() as unknown as typeof fetch
      globalThis.fetch = initialFetch

      const routeModule = createModule({
        GET: () => new Response('ok'),
      })

      // Cold request patches globalThis.fetch and sets NEXT_PATCH_SYMBOL = true.
      await routeModule.handle(
        new NextRequest('http://localhost/api/test'),
        createTestContext()
      )
      expect(globalThis.fetch).not.toBe(initialFetch)
      expect(
        (globalThis.fetch as unknown as { __nextPatched?: boolean })
          .__nextPatched
      ).toBe(true)
      expect(globalRecord[NEXT_PATCH_SYMBOL]).toBe(true)

      // Warm handle() and prerender() skip patchFetch while NEXT_PATCH_SYMBOL === true.
      const sentinelFetch = jest.fn() as unknown as typeof fetch
      globalThis.fetch = sentinelFetch
      await routeModule.handle(
        new NextRequest('http://localhost/api/test'),
        createTestContext()
      )
      await routeModule.prerender(
        new NextRequest('http://localhost/api/test'),
        createTestContext()
      )
      expect(globalThis.fetch).toBe(sentinelFetch)

      // Non-boolean truthy value still triggers patchFetch (matching isFetchPatched).
      globalRecord[NEXT_PATCH_SYMBOL] = 'not-true'
      await routeModule.handle(
        new NextRequest('http://localhost/api/test'),
        createTestContext()
      )
      expect(globalThis.fetch).not.toBe(sentinelFetch)
      expect(
        (globalThis.fetch as unknown as { __nextPatched?: boolean })
          .__nextPatched
      ).toBe(true)
      expect(globalRecord[NEXT_PATCH_SYMBOL]).toBe(true)
    } finally {
      if (previousSymbol === undefined) {
        delete globalRecord[NEXT_PATCH_SYMBOL]
      } else {
        globalRecord[NEXT_PATCH_SYMBOL] = previousSymbol
      }
      globalThis.fetch = previousFetch
    }
  })

  it('auto-implements HEAD/OPTIONS and rejects unimplemented or unrecognized HTTP methods', async () => {
    const routeModule = createModule({
      GET: () => new Response('hello'),
    })

    const headRes = await routeModule.handle(
      new NextRequest('http://localhost/api/test', { method: 'HEAD' }),
      createTestContext()
    )
    expect(headRes.status).toBe(200)

    const optionsRes = await routeModule.handle(
      new NextRequest('http://localhost/api/test', { method: 'OPTIONS' }),
      createTestContext()
    )
    expect(optionsRes.status).toBe(204)
    expect(optionsRes.headers.get('allow')).toBe('GET, HEAD, OPTIONS')

    const postRes = await routeModule.handle(
      new NextRequest('http://localhost/api/test', { method: 'POST' }),
      createTestContext()
    )
    expect(postRes.status).toBe(405)

    for (const badMethod of [
      'PROPFIND',
      'constructor',
      '__proto__',
      'toString',
    ]) {
      const fakeReq = new NextRequest('http://localhost/api/test')
      Object.defineProperty(fakeReq, 'method', { value: badMethod })
      const badRes = await routeModule.handle(fakeReq, createTestContext())
      expect(badRes.status).toBe(400)
    }
  })
})
