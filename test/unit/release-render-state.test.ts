import { AsyncLocalStorage } from 'node:async_hooks'
import { PassThrough } from 'node:stream'
import { finished } from 'node:stream/promises'
import { setFlagsFromString } from 'node:v8'
import { runInNewContext } from 'node:vm'
import { createHangingInputAbortSignal } from 'next/dist/server/app-render/dynamic-rendering'
import {
  releasePrerenderStores,
  releaseRequestStoreCachesOnClose,
} from 'next/dist/server/app-render/release-render-state'
import type { WorkStore } from 'next/dist/server/app-render/work-async-storage.external'
import {
  getCacheSignal,
  getResumeDataCache,
  type WorkUnitStore,
} from 'next/dist/server/app-render/work-unit-async-storage.external'
import { isHangingPromiseRejectionError } from 'next/dist/server/dynamic-rendering-utils'
import { createPatchedFetcher } from 'next/dist/server/lib/patch-fetch'

type RequestStore = Parameters<typeof releaseRequestStoreCachesOnClose>[1]
type PrerenderStore = Parameters<typeof releasePrerenderStores>[0][number]
type ModernPrerenderStore = Exclude<
  PrerenderStore,
  { type: 'prerender-legacy' }
>
type RuntimePrerenderStore = Extract<
  PrerenderStore,
  { type: 'prerender-runtime' }
>
type StaticPrerenderStore = Extract<PrerenderStore, { type: 'prerender' }>
type RenderState<K extends keyof StaticPrerenderStore> = NonNullable<
  StaticPrerenderStore[K]
>

setFlagsFromString('--expose-gc')
const forceGarbageCollection = runInNewContext('gc') as () => void

// Only the fields that the helpers read or write matter here, and the helpers
// only drop references to render state, so it is stubbed.
function stub<T extends object>(fields: Partial<T> = {}): T {
  return fields as T
}

function createRequestStore() {
  return {
    type: 'request',
    resumeDataCache: stub<RenderState<'resumeDataCache'>>({ cache: new Map() }),
    cacheSignal: stub<RenderState<'cacheSignal'>>(),
  } as Partial<RequestStore> as RequestStore
}

function createPrerenderStore(
  type: ModernPrerenderStore['type'],
  { sharedSignal = false }: { sharedSignal?: boolean } = {}
) {
  const controller = new AbortController()
  const renderController = sharedSignal ? controller : new AbortController()
  const store = {
    type,
    controller,
    renderSignal: renderController.signal,
    revalidate: 60,
    tags: ['tag'],
    resumeDataCache: stub<RenderState<'resumeDataCache'>>({ cache: new Map() }),
    cacheSignal: stub<RenderState<'cacheSignal'>>(),
    dynamicTracking: stub<RenderState<'dynamicTracking'>>(),
    stagedRendering: stub<RenderState<'stagedRendering'>>(),
    prerenderDataTracking: stub<RenderState<'prerenderDataTracking'>>(),
    varyParamsAccumulator: stub<RenderState<'varyParamsAccumulator'>>(),
  } as Partial<ModernPrerenderStore> as ModernPrerenderStore
  return { store, controller, renderController }
}

describe('releaseRequestStoreCachesOnClose', () => {
  it('keeps the caches while the Flight stream is still open', async () => {
    const stream = new PassThrough()
    const requestStore = createRequestStore()
    const { resumeDataCache, cacheSignal } = requestStore
    releaseRequestStoreCachesOnClose(stream, requestStore)

    stream.write('row')
    stream.read()
    await new Promise((resolve) => setImmediate(resolve))

    expect(requestStore.resumeDataCache).toBe(resumeDataCache)
    expect(requestStore.cacheSignal).toBe(cacheSignal)
  })

  it('releases the caches when the Flight stream ends', async () => {
    const stream = new PassThrough()
    const requestStore = createRequestStore()
    releaseRequestStoreCachesOnClose(stream, requestStore)

    stream.resume()
    stream.end('row')
    await finished(stream)
    await new Promise((resolve) => setImmediate(resolve))

    expect(requestStore.resumeDataCache).toBeNull()
    expect(requestStore.cacheSignal).toBeNull()
  })

  it('releases the caches when the Flight stream errors', async () => {
    const stream = new PassThrough()
    const requestStore = createRequestStore()
    releaseRequestStoreCachesOnClose(stream, requestStore)

    stream.destroy(new Error('render failed'))
    await expect(finished(stream)).rejects.toThrow('render failed')
    await new Promise((resolve) => setImmediate(resolve))

    expect(requestStore.resumeDataCache).toBeNull()
    expect(requestStore.cacheSignal).toBeNull()
  })

  it('releases the caches when the Flight stream is destroyed before it ends', async () => {
    // This is what happens when the client disconnects.
    const stream = new PassThrough()
    const requestStore = createRequestStore()
    const closeListeners = stream.listenerCount('close')
    releaseRequestStoreCachesOnClose(stream, requestStore)

    stream.write('row')
    stream.destroy()
    await new Promise((resolve) => stream.once('close', resolve))

    expect(requestStore.resumeDataCache).toBeNull()
    expect(requestStore.cacheSignal).toBeNull()
    expect(stream.listenerCount('close')).toBe(closeListeners)
  })
})

describe('releasePrerenderStores', () => {
  it.each(['prerender', 'prerender-runtime', 'prerender-client'] as const)(
    'releases the render state of a %s store and keeps its results',
    (type) => {
      const { store } = createPrerenderStore(type)

      releasePrerenderStores([store])

      expect(store).toMatchObject({
        type,
        revalidate: 60,
        tags: ['tag'],
        resumeDataCache: null,
        cacheSignal: null,
        dynamicTracking: null,
        varyParamsAccumulator: null,
      })
    }
  )

  it('replaces aborted signals with new aborted ones, and keeps the others', () => {
    const aborted = createPrerenderStore('prerender')
    aborted.controller.abort(new Error('render finished'))
    aborted.renderController.abort(new Error('render finished'))
    const pending = createPrerenderStore('prerender')
    const { controller, renderSignal } = pending.store

    releasePrerenderStores([aborted.store, pending.store])

    expect(aborted.store.controller).not.toBe(aborted.controller)
    expect(aborted.store.controller.signal.aborted).toBe(true)
    expect(aborted.store.renderSignal).not.toBe(aborted.renderController.signal)
    expect(aborted.store.renderSignal.aborted).toBe(true)
    expect(pending.store.controller).toBe(controller)
    expect(pending.store.renderSignal).toBe(renderSignal)
    expect(renderSignal.aborted).toBe(false)
  })

  it('keeps the render signal and the controller signal the same when they were', () => {
    const { store, controller } = createPrerenderStore('prerender-runtime', {
      sharedSignal: true,
    })
    controller.abort()

    releasePrerenderStores([store])

    expect(store.renderSignal).toBe(store.controller.signal)
    expect(store.renderSignal.aborted).toBe(true)
  })

  it('releases the stores of a render that throws, once', async () => {
    const prerenderStoresToRelease: Array<PrerenderStore> = []
    const initial = createPrerenderStore('prerender')
    const final = createPrerenderStore('prerender')

    // Mirrors how app-render registers each store when it creates it, and
    // releases the list in a `finally` around the render.
    async function render() {
      prerenderStoresToRelease.push(initial.store)
      initial.controller.abort()
      initial.renderController.abort()
      prerenderStoresToRelease.push(final.store)
      final.renderController.abort()
      throw new Error('render failed')
    }
    await expect(
      render().finally(() => releasePrerenderStores(prerenderStoresToRelease))
    ).rejects.toThrow('render failed')

    expect(prerenderStoresToRelease).toEqual([])
    expect(initial.store.resumeDataCache).toBeNull()
    expect(final.store.resumeDataCache).toBeNull()
    expect(initial.store.controller.signal.aborted).toBe(true)
    expect(initial.store.renderSignal.aborted).toBe(true)
    expect(final.store.controller).toBe(final.controller)
    expect(final.store.controller.signal.aborted).toBe(false)
    expect(final.store.renderSignal.aborted).toBe(true)

    const { controller, renderSignal } = initial.store
    // The list is empty now, so releasing it again does nothing.
    releasePrerenderStores(prerenderStoresToRelease)
    expect(initial.store.controller).toBe(controller)
    expect(initial.store.renderSignal).toBe(renderSignal)

    // Releasing a released store again keeps what a late reader observes.
    releasePrerenderStores([initial.store, final.store])
    expect(initial.store.controller.signal.aborted).toBe(true)
    expect(initial.store.renderSignal.aborted).toBe(true)
    expect(final.store.controller).toBe(final.controller)
    expect(final.store.renderSignal.aborted).toBe(true)
  })

  it('empties the list, so releasing it again does nothing', () => {
    const { store } = createPrerenderStore('prerender')
    const stores = [store]

    releasePrerenderStores(stores)
    expect(stores).toEqual([])

    const resumeDataCache = { cache: new Map() }
    Object.assign(store, { resumeDataCache })
    releasePrerenderStores(stores)
    expect(store).toMatchObject({ resumeDataCache })
  })

  it('does not keep the closures that aborted or released the render alive', async () => {
    const { store, renderStateRef } = abortAndReleaseInClosures()

    await expectCollected(renderStateRef)
    expect(store.controller.signal.aborted).toBe(true)
    expect(store.renderSignal.aborted).toBe(true)
  })
})

// A timer scheduled during a runtime prerender can call `fetch()` or a
// `'use cache'` function after the prerender has finished, and so after its
// store was released. Its result is discarded either way.
describe('late reads from a released prerender-runtime store', () => {
  function createFinishedRuntimePrerenderStore() {
    const { store, controller } = createPrerenderStore('prerender-runtime', {
      sharedSignal: true,
    })
    controller.abort()
    Object.assign(store, {
      cacheSignal: {
        beginRead: jest.fn(),
        endRead: jest.fn(),
        inputReady: () => Promise.resolve(),
      },
      stagedRendering: { finalStage: null, waitForStage: jest.fn() },
    })
    return store as RuntimePrerenderStore
  }

  it.each([{}, { cache: 'no-store' }] as const)(
    'fetch(url, %j) rejects as before the release, without fetching',
    async (init) => {
      async function lateFetch(release: boolean) {
        const store = createFinishedRuntimePrerenderStore()
        if (release) {
          releasePrerenderStores([store])
        }
        const originalFetch = jest.fn<Promise<Response>, []>()
        const workAsyncStorage = new AsyncLocalStorage<WorkStore>()
        const workUnitAsyncStorage = new AsyncLocalStorage<WorkUnitStore>()
        const patchedFetch = createPatchedFetcher(originalFetch, {
          workAsyncStorage,
          workUnitAsyncStorage,
        })
        const workStore = { page: '/', route: '/' } as Partial<WorkStore>

        const error = await workAsyncStorage.run(workStore as WorkStore, () =>
          workUnitAsyncStorage.run(store, () =>
            patchedFetch('https://example.com', init).then(
              () => null,
              (err: unknown) => err
            )
          )
        )
        return { error, originalFetch }
      }

      for (const release of [false, true]) {
        const { error, originalFetch } = await lateFetch(release)
        expect(isHangingPromiseRejectionError(error)).toBe(true)
        expect(originalFetch).not.toHaveBeenCalled()
      }
    }
  )

  it("'use cache' misses the resume data cache and doesn't wait for a stage", async () => {
    const store = createFinishedRuntimePrerenderStore()

    releasePrerenderStores([store])

    // These are the reads of the outer store that `'use cache'` makes before
    // it runs or reads the cache function. Without a resume data cache, the
    // lookup in it is skipped, which is a miss. Without a staged rendering
    // controller, `'use cache: private'` and a short-lived entry don't wait
    // for a stage.
    expect(getResumeDataCache(store)).toBeNull()
    expect(getCacheSignal(store)).toBeNull()
    expect(store.stagedRendering).toBeNull()
    // Without a cache signal or staged rendering controller, inputs that hang
    // are given up on after a tick, like in a final prerender.
    const hangingInputSignal = createHangingInputAbortSignal(store)
    await new Promise((resolve) => setImmediate(resolve))
    expect(hangingInputSignal.aborted).toBe(true)
    // A dynamic `'use cache'` still rejects on the aborted render signal.
    expect(store.renderSignal.aborted).toBe(true)
  })
})

// The abort reasons are created by calls from closures over `renderState`, like
// in a render. Their stacks' frames retain those closures until formatted.
function abortAndReleaseInClosures() {
  const renderState = { rows: new Array(1000).fill('row') }
  const { store, controller, renderController } =
    createPrerenderStore('prerender')

  const finishRender = () => {
    void renderState
    controller.abort()
    renderController.abort()
  }
  finishRender()

  const release = () => {
    void renderState
    releasePrerenderStores([store])
  }
  release()

  return { store, renderStateRef: new WeakRef(renderState) }
}

async function expectCollected(ref: WeakRef<object>): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt++) {
    forceGarbageCollection()
    await new Promise<void>((resolve) => setImmediate(resolve))
  }

  expect(ref.deref()).toBeUndefined()
}
