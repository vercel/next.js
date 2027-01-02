import {
  RouterActionType,
  ScrollBehavior,
  type ReadonlyReducerState,
  type ServerActionAction,
} from './router-reducer/router-reducer-types'
import type { PendingInitialHydrationSeed } from './client-runtime-hooks'
import type { AppRouterInstance } from '../../shared/lib/app-router-context.shared-runtime'
import { AppStage } from './segment-cache/types'

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i++) {
    await Promise.resolve()
  }
}

type MockNavRuntime = {
  schedulePrefetchTask: jest.Mock
  cancelPrefetchTask: jest.Mock
  reschedulePrefetchTask: jest.Mock
  isPrefetchTaskDirty: jest.Mock
  initialCacheSeedReady: Promise<void> | null
}

describe('lazy-navigation-runtime (production lazy path)', () => {
  const originalEnv = process.env
  const originalWindow = globalThis.window
  const originalLocation = globalThis.location
  const originalIntersectionObserver = globalThis.IntersectionObserver

  let assignMock: jest.Mock
  let replaceMock: jest.Mock
  let reloadMock: jest.Mock

  function setupBrowserEnv(href = 'https://example.com/start') {
    assignMock = jest.fn()
    replaceMock = jest.fn()
    reloadMock = jest.fn()

    const mockLocation = {
      href,
      origin: new URL(href).origin,
      pathname: new URL(href).pathname,
      search: new URL(href).search,
      assign: assignMock,
      replace: replaceMock,
      reload: reloadMock,
    }

    const mockWindow = {
      location: mockLocation,
      navigator: { userAgent: 'Mozilla/5.0' },
      next: {} as { __pendingUrl?: URL },
    }

    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: mockWindow,
    })
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      writable: true,
      value: mockLocation,
    })
    return { mockWindow, mockLocation }
  }

  beforeEach(() => {
    jest.resetModules()
    jest.dontMock('./client-navigation-runtime')
    jest.dontMock('./lazy-navigation-runtime')
    jest.dontMock('./app-router-instance')
    jest.dontMock('./segment-cache/optimistic-routes')
    jest.dontMock('./segment-cache/cache')
    jest.dontMock('./segment-cache/bfcache')
    jest.dontMock('./sequential-router-queue')
    jest.dontMock('./router-reducer/router-reducer')
    jest.dontMock('./prefetch')
    jest.dontMock('./segment-cache/scheduler')
    jest.dontMock('./router-transition')
    jest.dontMock('react')

    process.env = {
      ...originalEnv,
      NODE_ENV: 'production',
    }
    delete process.env.__NEXT_EXPOSE_TESTING_API
    delete process.env.__NEXT_USE_OFFLINE
    delete process.env.__NEXT_CONCURRENT_ROUTER_QUEUE
    delete process.env.__NEXT_GESTURE_TRANSITION
    delete process.env.__NEXT_PREPARE_NAVIGATION
    delete process.env.__NEXT_INSTRUMENTATION_CLIENT_ROUTER_TRANSITION_EVENTS
    delete process.env.__NEXT_APP_NAV_FAIL_HANDLING
    delete process.env.__NEXT_ROUTER_BASEPATH
  })

  afterEach(() => {
    process.env = originalEnv
    Object.defineProperty(globalThis, 'window', {
      configurable: true,
      writable: true,
      value: originalWindow,
    })
    Object.defineProperty(globalThis, 'location', {
      configurable: true,
      writable: true,
      value: originalLocation,
    })
    Object.defineProperty(globalThis, 'IntersectionObserver', {
      configurable: true,
      writable: true,
      value: originalIntersectionObserver,
    })
    jest.restoreAllMocks()
  })

  it('rejects Server Action callers, keeps router state intact, and allows retry when the runtime chunk fails to load', async () => {
    setupBrowserEnv()
    const chunkError = new Error('ChunkLoadError: navigation runtime failed')
    let shouldFail = true
    const reducerMock = jest.fn((state) => ({ ...state, updated: true }))

    jest.doMock('./client-navigation-runtime', () => {
      if (shouldFail) {
        throw chunkError
      }
      return {
        reducer: reducerMock,
        initialCacheSeedReady: null,
      }
    })

    const { lazyReducer, getLoadedNavigationRuntime } =
      require('./lazy-navigation-runtime') as typeof import('./lazy-navigation-runtime')

    expect(getLoadedNavigationRuntime()).toBeNull()

    const initialState = { canonicalUrl: '/start' } as ReadonlyReducerState
    const reject = jest.fn()
    const resolve = jest.fn()

    const resultOnFailure = await lazyReducer(initialState, {
      type: RouterActionType.ServerAction,
      actionId: 'action-1',
      actionArgs: [],
      resolve,
      reject,
    })

    expect(reject).toHaveBeenCalledTimes(1)
    expect(reject).toHaveBeenCalledWith(chunkError)
    expect(resolve).not.toHaveBeenCalled()
    expect(resultOnFailure).toBe(initialState)
    expect(getLoadedNavigationRuntime()).toBeNull()

    // Subsequent attempt retries the dynamic import once the chunk is available.
    shouldFail = false
    const retryAction: ServerActionAction = {
      type: RouterActionType.ServerAction,
      actionId: 'action-2',
      actionArgs: [],
      resolve: jest.fn(),
      reject: jest.fn(),
    }
    const resultOnRetry = await lazyReducer(initialState, retryAction)

    expect(reducerMock).toHaveBeenCalledWith(initialState, retryAction)
    expect(resultOnRetry).toEqual({ canonicalUrl: '/start', updated: true })
  })

  it('recovers navigate, push, replace, traverse, restore, and refresh with hard navigation when the runtime chunk fails', async () => {
    const { mockWindow } = setupBrowserEnv('https://example.com/start')
    process.env.__NEXT_APP_NAV_FAIL_HANDLING = 'true'

    const chunkError = new Error('ChunkLoadError: navigation runtime failed')
    jest.doMock('./client-navigation-runtime', () => {
      throw chunkError
    })
    jest.doMock('react', () => ({
      ...jest.requireActual('react'),
      startTransition: (fn: () => void | Promise<void>) => {
        void fn()
      },
    }))

    const navigatorMod = require('./navigator') as typeof import('./navigator')

    navigatorMod.navigate(
      '/about',
      'push',
      ScrollBehavior.Default,
      null,
      undefined,
      null
    )
    expect(mockWindow.next.__pendingUrl?.href).toBe('https://example.com/about')
    await flushMicrotasks()
    expect(assignMock).toHaveBeenCalledWith('https://example.com/about')

    navigatorMod.navigate(
      '/replaced',
      'replace',
      ScrollBehavior.Default,
      null,
      undefined,
      null
    )
    await flushMicrotasks()
    expect(replaceMock).toHaveBeenCalledWith('https://example.com/replaced')

    navigatorMod.push('/pushed')
    await flushMicrotasks()
    expect(assignMock).toHaveBeenCalledWith('https://example.com/pushed')

    navigatorMod.replace('/replaced-2')
    await flushMicrotasks()
    expect(replaceMock).toHaveBeenCalledWith('https://example.com/replaced-2')

    navigatorMod.traverse('https://example.com/back', undefined)
    await flushMicrotasks()
    expect(reloadMock).toHaveBeenCalledTimes(1)

    navigatorMod.refresh()
    await flushMicrotasks()
    expect(reloadMock).toHaveBeenCalledTimes(2)

    // restore() with matching location reloads (including hash-only changes);
    // restore() with a different URL replaces without adding a history entry.
    navigatorMod.restore(new URL('https://example.com/start'), undefined)
    await flushMicrotasks()
    expect(reloadMock).toHaveBeenCalledTimes(3)

    navigatorMod.restore(new URL('https://example.com/filtered?q=1'), undefined)
    await flushMicrotasks()
    expect(replaceMock).toHaveBeenCalledWith('https://example.com/filtered?q=1')
  })

  it('keeps initial segment-cache seeding off the navigation critical path and preserves the hydration timestamp', async () => {
    setupBrowserEnv('https://example.com/initial')

    const discoverKnownRouteMock = jest.fn()
    // Simulate a Partial Prefetching stream whose cache write stays pending.
    const neverResolvingCacheWrite = new Promise<void>(() => {})
    const bufferAndWriteMock = jest.fn(() => neverResolvingCacheWrite)
    const writeToBFCacheMock = jest.fn()
    const computeDynamicStaleAtMock = jest.fn(() => 2_000_000)
    const pushMock = jest.fn()

    jest.doMock('./segment-cache/optimistic-routes', () => ({
      discoverKnownRoute: discoverKnownRouteMock,
    }))
    jest.doMock('./segment-cache/cache', () => ({
      bufferAndWriteNavigationResponse: bufferAndWriteMock,
      segmentCacheMap: {},
    }))
    jest.doMock('./segment-cache/bfcache', () => ({
      computeDynamicStaleAt: computeDynamicStaleAtMock,
      writeToBFCache: writeToBFCacheMock,
    }))
    jest.doMock('./sequential-router-queue', () => ({
      navigate: jest.fn(),
      push: pushMock,
      replace: jest.fn(),
      prepare: jest.fn(),
      traverse: jest.fn(),
      restore: jest.fn(),
      refresh: jest.fn(),
      hmrRefresh: jest.fn(),
    }))
    jest.doMock('./router-reducer/router-reducer', () => ({
      reducer: jest.fn(),
    }))
    jest.doMock('./prefetch', () => ({
      prefetchRoute: jest.fn(),
    }))
    jest.doMock('./segment-cache/scheduler', () => ({
      schedulePrefetchTask: jest.fn(),
      cancelPrefetchTask: jest.fn(),
      reschedulePrefetchTask: jest.fn(),
      isPrefetchTaskDirty: jest.fn(),
    }))
    jest.doMock('./router-transition', () => ({
      initializeRouterTransitionModules: jest.fn(),
    }))
    jest.doMock('react', () => ({
      ...jest.requireActual('react'),
      startTransition: (fn: () => void | Promise<void>) => {
        void fn()
      },
    }))

    const { setPendingInitialHydrationSeed } =
      require('./client-runtime-hooks') as typeof import('./client-runtime-hooks')

    const hydrationTimestamp = 1_000_000
    const laterTimestamp = 1_600_000
    jest.spyOn(Date, 'now').mockReturnValue(laterTimestamp)

    const fakeNode = { varyPath: {}, data: {}, slots: null }
    const seed = {
      navigatedAt: hydrationTimestamp,
      pathname: '/initial',
      search: '',
      initialRoot: { tree: fakeNode, head: fakeNode },
      dynamicStaleTimeSeconds: 300,
      initialCouldBeIntercepted: false,
      canonicalUrl: '/initial',
      renderedSearch: '',
      supportsPerSegmentPrefetching: true,
      payloadForCacheWrite: {
        t: {},
        r: undefined,
        s: undefined,
        a: undefined,
        p: {}, // Embedded runtime prefetch stream
      },
      isPartial: true,
      initialRSCPayloadChunks: null,
      initialTree: ['__PAGE__', {}],
    } as unknown as PendingInitialHydrationSeed
    setPendingInitialHydrationSeed(seed)

    const navigatorMod = require('./navigator') as typeof import('./navigator')

    navigatorMod.push('/next-page')
    await flushMicrotasks()

    // Navigation proceeds immediately without awaiting the pending seed write,
    // even while initialCacheSeedReady is still pending for deferred prefetches.
    const { getLoadedNavigationRuntime } =
      require('./lazy-navigation-runtime') as typeof import('./lazy-navigation-runtime')
    expect(getLoadedNavigationRuntime()?.initialCacheSeedReady).not.toBeNull()
    expect(pushMock).toHaveBeenCalledWith('/next-page', undefined)
    // Both route discovery and segment-cache write use seed.navigatedAt.
    expect(discoverKnownRouteMock).toHaveBeenCalledWith(
      hydrationTimestamp,
      '/initial',
      '',
      null,
      null,
      expect.anything(),
      false,
      '/initial',
      '',
      true,
      false
    )
    expect(bufferAndWriteMock).toHaveBeenCalledWith(
      hydrationTimestamp,
      expect.anything(),
      true,
      null,
      expect.anything(),
      '',
      expect.anything()
    )
  })

  it('does not start a deferred prefetch when a visible Link unmounts while the navigation runtime is loading', async () => {
    setupBrowserEnv('https://example.com/start')
    Object.defineProperty(globalThis, 'IntersectionObserver', {
      configurable: true,
      writable: true,
      value: class {
        observe = jest.fn()
        unobserve = jest.fn()
        disconnect = jest.fn()
      },
    })

    const schedulePrefetchTaskMock = jest.fn()
    const cancelPrefetchTaskMock = jest.fn()
    let loadedRuntime: MockNavRuntime | null = null
    let resolveRuntime!: (mod: MockNavRuntime) => void
    const runtimePromise = new Promise<MockNavRuntime>((resolve) => {
      resolveRuntime = resolve
    })

    jest.doMock('./lazy-navigation-runtime', () => ({
      getLoadedNavigationRuntime: () => loadedRuntime,
      loadNavigationRuntime: () => runtimePromise,
      preloadNavigationRuntime: jest.fn(),
    }))
    jest.doMock('./app-router-instance', () => ({
      getCurrentAppRouterState: () => ({
        nextUrl: null,
        root: {},
      }),
    }))

    const links = require('./links') as typeof import('./links')
    const element = {} as HTMLAnchorElement
    links.mountLinkInstance(
      element,
      '/target',
      {} as AppRouterInstance,
      AppStage.Shell,
      true,
      jest.fn(),
      null
    )

    // Link enters viewport while runtime is still loading, then unmounts before it resolves.
    links.onLinkVisibilityChanged(element, true)
    links.unmountPrefetchableInstance(element)

    loadedRuntime = {
      schedulePrefetchTask: schedulePrefetchTaskMock,
      cancelPrefetchTask: cancelPrefetchTaskMock,
      reschedulePrefetchTask: jest.fn(),
      isPrefetchTaskDirty: jest.fn(),
      initialCacheSeedReady: null,
    }
    resolveRuntime(loadedRuntime)
    await flushMicrotasks()

    expect(schedulePrefetchTaskMock).not.toHaveBeenCalled()
  })
})
