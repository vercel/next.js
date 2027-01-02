import { AsyncLocalStorage } from 'node:async_hooks'
import type {
  RequestStore,
  WorkUnitStore,
} from '../app-render/work-unit-async-storage.external'
import { workUnitAsyncStorage as globalWorkUnitAsyncStorage } from '../app-render/work-unit-async-storage.external'
import type { WorkStore } from '../app-render/work-async-storage.external'
import { workAsyncStorage as globalWorkAsyncStorage } from '../app-render/work-async-storage.external'
import { IncrementalCache } from './incremental-cache'
import { CachedRouteKind } from '../response-cache'
import { createPrerenderResumeDataCache } from '../resume-data-cache/resume-data-cache'
import { createPatchedFetcher } from './patch-fetch'
import { registerLocalSpanRecorder } from './trace/local-span-recorder'
import {
  setSpanRecorderForTest,
  type SpanStoreRecord,
} from './trace/span-store'

const originalDevServer = process.env.__NEXT_DEV_SERVER
const spanRecords: SpanStoreRecord[] = []

describe('createPatchedFetcher', () => {
  beforeEach(() => {
    process.env.__NEXT_DEV_SERVER = '1'
    registerLocalSpanRecorder()
  })

  afterEach(() => {
    if (originalDevServer === undefined) {
      delete process.env.__NEXT_DEV_SERVER
    } else {
      process.env.__NEXT_DEV_SERVER = originalDevServer
    }
    setSpanRecorderForTest(undefined)
    spanRecords.length = 0
  })

  it('should not buffer a streamed response', async () => {
    const mockFetch: jest.MockedFunction<typeof fetch> = jest.fn()
    let streamChunk: () => void

    const readableStream = new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('stream start'))
        streamChunk = () => {
          controller.enqueue(new TextEncoder().encode('stream end'))
          controller.close()
        }
      },
    })

    mockFetch.mockResolvedValue(new Response(readableStream))

    const workAsyncStorage = new AsyncLocalStorage<WorkStore>()

    const workUnitAsyncStorage = new AsyncLocalStorage<WorkUnitStore>()

    const patchedFetch = createPatchedFetcher(mockFetch, {
      // workUnitAsyncStorage does not need to provide a store for this test.
      workAsyncStorage,
      workUnitAsyncStorage,
    })

    let resolveIncrementalCacheSet: () => void

    const incrementalCacheSetPromise = new Promise<void>((resolve) => {
      resolveIncrementalCacheSet = resolve
    })

    const incrementalCache = {
      get: jest.fn(),
      set: jest.fn(() => resolveIncrementalCacheSet()),
      generateCacheKey: jest.fn(() => 'test-cache-key'),
      lock: jest.fn(() => () => {}),
    } as unknown as IncrementalCache

    // We only need to provide a few of the WorkStore properties.
    const workStore: Partial<WorkStore> = {
      page: '/',
      route: '/',
      incrementalCache,
    }

    await workAsyncStorage.run(workStore as WorkStore, async () => {
      const response = await patchedFetch('https://example.com', {
        cache: 'force-cache',
      })

      if (!response.body) {
        throw new Error(`Response body is ${JSON.stringify(response.body)}.`)
      }

      const reader = response.body.getReader()
      let result = await reader.read()
      const textDecoder = new TextDecoder()
      expect(textDecoder.decode(result.value)).toBe('stream start')
      streamChunk()
      result = await reader.read()
      expect(textDecoder.decode(result.value)).toBe('stream end')

      await incrementalCacheSetPromise

      expect(incrementalCache.set).toHaveBeenCalledWith(
        'test-cache-key',
        {
          data: {
            body: btoa('stream startstream end'),
            headers: {},
            status: 200,
            url: '', // the mocked response does not have a URL
          },
          kind: 'FETCH',
          revalidate: 31536000, // default of one year
        },
        {
          fetchCache: true,
          fetchIdx: 1,
          fetchUrl: 'https://example.com/',
          tags: [],
          isImplicitBuildTimeCache: false,
        }
      )
    })
    // Setting a lower timeout than default, because the test will fail with a
    // timeout when we regress and buffer the response.
  }, 1000)

  it('records fetch outcome attributes on local AppRender.fetch spans', async () => {
    setSpanRecorderForTest((span) => spanRecords.push(span))

    const mockFetch: jest.MockedFunction<typeof fetch> = jest.fn()
    mockFetch.mockResolvedValue(new Response('ok', { status: 201 }))

    const workAsyncStorage = new AsyncLocalStorage<WorkStore>()
    const workUnitAsyncStorage = new AsyncLocalStorage<WorkUnitStore>()
    const patchedFetch = createPatchedFetcher(mockFetch, {
      workAsyncStorage,
      workUnitAsyncStorage,
    })

    const workStore: Partial<WorkStore> = {
      page: '/',
      route: '/',
      shouldTrackFetchMetrics: true,
    }

    await workAsyncStorage.run(workStore as WorkStore, async () => {
      await patchedFetch('https://example.com/api', {
        cache: 'no-store',
      })
    })

    expect(
      spanRecords.filter(
        (span) => span.name === 'fetch GET https://example.com/api'
      )
    ).toEqual([
      expect.objectContaining({
        name: 'fetch GET https://example.com/api',
        status: 'ok',
        attributes: expect.objectContaining({
          'next.span_type': 'AppRender.fetch',
          'http.url': 'https://example.com/api',
          'http.method': 'GET',
          'http.status_code': 201,
          'next.fetch.idx': 2,
          'next.fetch.cache_status': 'skip',
          'next.fetch.cache_reason': 'cache: no-store',
        }),
      }),
    ])
  })

  it.each(
    [200, 201, 302, 399, 400, 404, 499, 500, 599, 600].flatMap((status) =>
      [false, true].map((shouldTrackFetchMetrics) => ({
        status,
        shouldTrackFetchMetrics,
      }))
    )
  )(
    'records HTTP $status with fetch metrics=$shouldTrackFetchMetrics',
    async ({ status, shouldTrackFetchMetrics }) => {
      setSpanRecorderForTest((span) => spanRecords.push(span))

      const originResponse = new Response('response body', {
        status: Math.min(status, 599),
        headers: { 'x-test-header': 'response header' },
      })
      if (status === 600) {
        Object.defineProperty(originResponse, 'status', { value: status })
      }
      const mockFetch: jest.MockedFunction<typeof fetch> = jest.fn()
      mockFetch.mockResolvedValue(originResponse)
      const workAsyncStorage = new AsyncLocalStorage<WorkStore>()
      const patchedFetch = createPatchedFetcher(mockFetch, {
        workAsyncStorage,
        workUnitAsyncStorage: new AsyncLocalStorage<WorkUnitStore>(),
      })
      const workStore: Partial<WorkStore> = {
        page: '/',
        route: '/',
        shouldTrackFetchMetrics,
      }

      const response = await workAsyncStorage.run(workStore as WorkStore, () =>
        patchedFetch('https://example.com/api', { cache: 'no-store' })
      )

      expect(response).toBe(originResponse)
      expect(response.status).toBe(status)
      expect(response.headers.get('x-test-header')).toBe('response header')
      expect(await response.text()).toBe('response body')

      expect(spanRecords).toHaveLength(1)
      const span = spanRecords[0]
      const isHttpError = status >= 400
      expect(span.status).toBe(isHttpError ? 'error' : 'ok')
      expect(span.attributes?.['http.status_code']).toBe(status)
      expect(span.attributes?.['error.type']).toBe(
        isHttpError ? String(status) : undefined
      )
      expect(
        (span.events ?? []).filter((event) => event.name === 'exception')
      ).toEqual([])
      expect(span.error).toBeUndefined()
      expect(workStore.fetchMetrics?.length ?? 0).toBe(
        shouldTrackFetchMetrics ? 1 : 0
      )
    }
  )

  it.each([
    { cachedStatus: 404, originStatus: 200, isStale: false },
    { cachedStatus: 200, originStatus: 503, isStale: true },
  ])(
    'classifies cached HTTP $cachedStatus with background HTTP $originStatus, stale=$isStale',
    async ({ cachedStatus, originStatus, isStale }) => {
      setSpanRecorderForTest((span) => spanRecords.push(span))

      const mockFetch: jest.MockedFunction<typeof fetch> = jest.fn()
      mockFetch.mockResolvedValue(
        new Response('origin body', { status: originStatus })
      )
      const incrementalCache = {
        get: jest.fn().mockResolvedValue({
          isStale,
          value: {
            kind: CachedRouteKind.FETCH,
            revalidate: 3600,
            data: {
              body: btoa('cached body'),
              headers: {},
              status: cachedStatus,
              url: 'https://example.com/api',
            },
          },
        }),
        generateCacheKey: jest.fn().mockResolvedValue('test-cache-key'),
        lock: jest.fn().mockResolvedValue(() => {}),
      } as unknown as IncrementalCache
      const workAsyncStorage = new AsyncLocalStorage<WorkStore>()
      const patchedFetch = createPatchedFetcher(mockFetch, {
        workAsyncStorage,
        workUnitAsyncStorage: new AsyncLocalStorage<WorkUnitStore>(),
      })
      const workStore: Partial<WorkStore> = {
        page: '/',
        route: '/',
        incrementalCache,
      }

      const response = await workAsyncStorage.run(workStore as WorkStore, () =>
        patchedFetch('https://example.com/api', { cache: 'force-cache' })
      )
      await Promise.all(Object.values(workStore.pendingRevalidates ?? {}))

      expect(response.status).toBe(cachedStatus)
      expect(await response.text()).toBe('cached body')
      expect(mockFetch).toHaveBeenCalledTimes(isStale ? 1 : 0)
      expect(spanRecords).toHaveLength(1)
      expect(spanRecords[0].status).toBe(cachedStatus === 404 ? 'error' : 'ok')
      expect(spanRecords[0].attributes?.['http.status_code']).toBe(cachedStatus)
      expect(spanRecords[0].attributes?.['next.fetch.cache_status']).toBe('hit')
      expect(spanRecords[0].attributes?.['error.type']).toBe(
        cachedStatus === 404 ? '404' : undefined
      )
      expect(
        (spanRecords[0].events ?? []).filter(
          (event) => event.name === 'exception'
        )
      ).toHaveLength(0)
      expect(spanRecords[0].error).toBeUndefined()
    }
  )

  it('records an HTTP error without buffering the response stream', async () => {
    setSpanRecorderForTest((span) => spanRecords.push(span))
    let controller!: ReadableStreamDefaultController<Uint8Array>
    const readableStream = new ReadableStream<Uint8Array>({
      start(streamController) {
        controller = streamController
        controller.enqueue(new TextEncoder().encode('stream start'))
      },
    })
    const originResponse = new Response(readableStream, { status: 500 })
    const mockFetch: jest.MockedFunction<typeof fetch> = jest.fn()
    mockFetch.mockResolvedValue(originResponse)
    const workAsyncStorage = new AsyncLocalStorage<WorkStore>()
    const patchedFetch = createPatchedFetcher(mockFetch, {
      workAsyncStorage,
      workUnitAsyncStorage: new AsyncLocalStorage<WorkUnitStore>(),
    })

    const response = await workAsyncStorage.run(
      { page: '/', route: '/' } as WorkStore,
      () => patchedFetch('https://example.com/api', { cache: 'no-store' })
    )

    expect(response).toBe(originResponse)
    expect(response.bodyUsed).toBe(false)
    expect(spanRecords).toHaveLength(1)
    expect(spanRecords[0].status).toBe('error')
    controller.close()
    expect(await response.text()).toBe('stream start')
  }, 1000)

  it('preserves the original exception when fetch rejects', async () => {
    setSpanRecorderForTest((span) => spanRecords.push(span))
    const error = new TypeError('fetch failed')
    const mockFetch: jest.MockedFunction<typeof fetch> = jest.fn()
    mockFetch.mockRejectedValue(error)
    const workAsyncStorage = new AsyncLocalStorage<WorkStore>()
    const patchedFetch = createPatchedFetcher(mockFetch, {
      workAsyncStorage,
      workUnitAsyncStorage: new AsyncLocalStorage<WorkUnitStore>(),
    })

    await expect(
      workAsyncStorage.run({ page: '/', route: '/' } as WorkStore, () =>
        patchedFetch('https://example.com/api', { cache: 'no-store' })
      )
    ).rejects.toBe(error)

    expect(spanRecords).toHaveLength(1)
    expect(spanRecords[0].status).toBe('error')
    expect(spanRecords[0].attributes?.['error.type']).toBe('TypeError')
    expect(spanRecords[0].events).toEqual([
      expect.objectContaining({
        name: 'exception',
        attributes: {
          'exception.type': 'TypeError',
          'exception.message': 'fetch failed',
        },
      }),
    ])
  })

  it('returns HTTP error responses when fetch spans are disabled', async () => {
    setSpanRecorderForTest((span) => spanRecords.push(span))
    const originalOtelFetchDisabled = process.env.NEXT_OTEL_FETCH_DISABLED
    process.env.NEXT_OTEL_FETCH_DISABLED = '1'

    try {
      const originResponse = new Response('response body', { status: 404 })
      const mockFetch: jest.MockedFunction<typeof fetch> = jest.fn()
      mockFetch.mockResolvedValue(originResponse)
      const workAsyncStorage = new AsyncLocalStorage<WorkStore>()
      const patchedFetch = createPatchedFetcher(mockFetch, {
        workAsyncStorage,
        workUnitAsyncStorage: new AsyncLocalStorage<WorkUnitStore>(),
      })

      const response = await workAsyncStorage.run(
        { page: '/', route: '/' } as WorkStore,
        () => patchedFetch('https://example.com/api', { cache: 'no-store' })
      )

      expect(response).toBe(originResponse)
      expect(await response.text()).toBe('response body')
      expect(spanRecords).toEqual([])
    } finally {
      if (originalOtelFetchDisabled === undefined) {
        delete process.env.NEXT_OTEL_FETCH_DISABLED
      } else {
        process.env.NEXT_OTEL_FETCH_DISABLED = originalOtelFetchDisabled
      }
    }
  })
  it('shares a 204 response between fetches deduped during a foreground revalidate', async () => {
    const mockFetch: jest.MockedFunction<typeof fetch> = jest.fn()
    mockFetch.mockImplementation(
      async () => new Response(null, { status: 204 })
    )

    const workAsyncStorage = new AsyncLocalStorage<WorkStore>()
    const workUnitAsyncStorage = new AsyncLocalStorage<WorkUnitStore>()
    const patchedFetch = createPatchedFetcher(mockFetch, {
      workAsyncStorage,
      workUnitAsyncStorage,
    })

    // A stale entry makes the fetch revalidate in the foreground, because the
    // consumer will persist the result in a server cache.
    const incrementalCache = {
      get: jest.fn(async () => ({
        isStale: true,
        value: {
          kind: 'FETCH',
          data: { body: '', headers: {}, status: 200, url: '' },
          revalidate: 1,
        },
      })),
      set: jest.fn(),
      generateCacheKey: jest.fn(() => 'test-cache-key'),
      lock: jest.fn(() => () => {}),
    } as unknown as IncrementalCache

    const workStore: Partial<WorkStore> = {
      page: '/',
      route: '/',
      incrementalCache,
    }

    const workUnitStore = {
      type: 'prerender-legacy',
      phase: 'render',
      rootParams: {},
      implicitTags: { tags: [], expirationsByCacheKind: new Map() },
      revalidate: 1,
      expire: Infinity,
      stale: Infinity,
      tags: [],
    } as unknown as WorkUnitStore

    await workAsyncStorage.run(workStore as WorkStore, () =>
      workUnitAsyncStorage.run(workUnitStore, async () => {
        const responses = await Promise.all([
          patchedFetch('https://example.com', { cache: 'force-cache' }),
          patchedFetch('https://example.com', { cache: 'force-cache' }),
        ])

        expect(mockFetch).toHaveBeenCalledTimes(1)
        for (const response of responses) {
          expect(response.status).toBe(204)
          expect(response.body).toBeNull()
        }
      })
    )
  })

  it('marks accessedRuntimePrefetchData synchronously for uncached fetches and RDC misses in production request renders', async () => {
    delete process.env.__NEXT_DEV_SERVER

    const mockFetch: jest.MockedFunction<typeof fetch> = jest.fn()
    mockFetch.mockImplementation(
      async (input) =>
        new Response('ok', {
          status:
            typeof input === 'string' && input.includes('status=500')
              ? 500
              : 200,
        })
    )

    const incrementalCache = new IncrementalCache({
      dev: false,
      requestHeaders: {},
      previewProps: {
        previewModeId: 'id',
        previewModeSigningKey: 'key',
        previewModeEncryptionKey: 'enc',
      },
      prerenderManifest: {
        version: 4,
        routes: {},
        dynamicRoutes: {},
        notFoundRoutes: [],
      },
    })

    const patchedFetch = createPatchedFetcher(mockFetch, {
      workAsyncStorage: globalWorkAsyncStorage,
      workUnitAsyncStorage: globalWorkUnitAsyncStorage,
    })

    const runWithRequestStore = async (
      fn: (requestStore: RequestStore) => Promise<void>,
      options?: {
        populateRdcKey?: string
        pendingRevalidatedTags?: Array<{ tag: string; revalidatedAt: number }>
      }
    ) => {
      const resumeDataCache = createPrerenderResumeDataCache()
      if (options?.populateRdcKey) {
        resumeDataCache.fetch.set(options.populateRdcKey, {
          kind: CachedRouteKind.FETCH,
          data: {
            body: Buffer.from('from-rdc').toString('base64'),
            headers: {},
            status: 200,
            url: 'https://example.com/cached',
          },
          revalidate: 60,
        })
      }

      const workStore: Partial<WorkStore> = {
        page: '/',
        route: '/',
        incrementalCache,
        pendingRevalidatedTags: options?.pendingRevalidatedTags,
      }

      const requestStore = {
        type: 'request',
        phase: 'render',
        implicitTags: { tags: [], expirationsByCacheKind: new Map() },
        resumeDataCache,
        accessedRuntimePrefetchData: false,
      } as unknown as RequestStore

      await globalWorkAsyncStorage.run(workStore as WorkStore, () =>
        globalWorkUnitAsyncStorage.run(requestStore, () => fn(requestStore))
      )
    }

    const uncachedVariants: Array<[string, () => Promise<Response>]> = [
      [
        'default fetch',
        () => patchedFetch('https://example.com/default', undefined),
      ],
      [
        'cache: no-store',
        () =>
          patchedFetch('https://example.com/no-store', { cache: 'no-store' }),
      ],
      [
        'cache: no-cache',
        () =>
          patchedFetch('https://example.com/no-cache', { cache: 'no-cache' }),
      ],
      [
        'next.revalidate: 0',
        () =>
          patchedFetch('https://example.com/revalidate-0', {
            next: { revalidate: 0 },
          }),
      ],
      [
        'Request with cache: no-store',
        () =>
          patchedFetch(
            new Request('https://example.com/req-no-store', {
              cache: 'no-store',
            }),
            undefined
          ),
      ],
      [
        'Request with init cache: no-store',
        () =>
          patchedFetch(new Request('https://example.com/req-init-no-store'), {
            cache: 'no-store',
          }),
      ],
    ]

    for (const [, invoke] of uncachedVariants) {
      await runWithRequestStore(async (requestStore) => {
        await invoke()
        expect(requestStore.accessedRuntimePrefetchData).toBe(true)
      })
    }

    // RDC hit keeps accessedRuntimePrefetchData === false.
    const cachedKey = await incrementalCache.generateCacheKey(
      'https://example.com/cached',
      { cache: 'force-cache' }
    )
    await runWithRequestStore(
      async (requestStore) => {
        const res = await patchedFetch('https://example.com/cached', {
          cache: 'force-cache',
        })
        expect(await res.text()).toBe('from-rdc')
        expect(requestStore.accessedRuntimePrefetchData).toBe(false)
      },
      { populateRdcKey: cachedKey }
    )

    // RDC miss returning 200 sets accessedRuntimePrefetchData === true
    // immediately before createCachedDynamicResponse writes back to the RDC.
    await runWithRequestStore(async (requestStore) => {
      const res = await patchedFetch('https://example.com/cold-200', {
        cache: 'force-cache',
      })
      expect(res.status).toBe(200)
      expect(requestStore.accessedRuntimePrefetchData).toBe(true)
    })

    // RDC miss returning 500 (never calls incrementalCache.set) still marks
    // accessedRuntimePrefetchData === true.
    await runWithRequestStore(async (requestStore) => {
      const res = await patchedFetch('https://example.com/cold?status=500', {
        cache: 'force-cache',
      })
      expect(res.status).toBe(500)
      expect(requestStore.accessedRuntimePrefetchData).toBe(true)
    })

    // RDC entry whose tag was invalidated via updateTag marks
    // accessedRuntimePrefetchData === true.
    const taggedKey = await incrementalCache.generateCacheKey(
      'https://example.com/cached',
      { cache: 'force-cache', next: { tags: ['my-tag'] } }
    )
    await runWithRequestStore(
      async (requestStore) => {
        await patchedFetch('https://example.com/cached', {
          cache: 'force-cache',
          next: { tags: ['my-tag'] },
        })
        expect(requestStore.accessedRuntimePrefetchData).toBe(true)
      },
      {
        populateRdcKey: taggedKey,
        pendingRevalidatedTags: [{ tag: 'my-tag', revalidatedAt: Date.now() }],
      }
    )
  })
})
