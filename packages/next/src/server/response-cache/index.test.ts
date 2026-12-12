import ResponseCache from './index'
import {
  CachedRouteKind,
  IncrementalCacheKind,
  type ResponseCacheEntry,
} from './types'
import { RouteKind } from '../route-kind'
import RenderResult, { type PrerenderFailure } from '../render-result'
import { HTML_CONTENT_TYPE_HEADER } from '../../lib/constants'
import { fromResponseCacheEntry } from './utils'

function mockIncrementalCache() {
  return {
    get: jest.fn().mockResolvedValue(null),
    set: jest.fn().mockResolvedValue(undefined),
  }
}

function makeCacheEntry(html: string): ResponseCacheEntry {
  return {
    value: {
      kind: CachedRouteKind.APP_PAGE,
      html: RenderResult.fromStatic(html, HTML_CONTENT_TYPE_HEADER),
      rscData: Buffer.from('rsc-payload'),
      postponed: undefined,
      status: 200,
      headers: undefined,
      segmentData: undefined,
      inlineScriptHashes: undefined,
    },
    cacheControl: { revalidate: 60, expire: undefined },
  }
}

describe('ResponseCache', () => {
  const route = { kind: RouteKind.APP_PAGE, sourceRoute: '/test/page' }

  it('rejects missing ownership even in minimal mode', () => {
    expect(() => {
      // @ts-expect-error response caches must explicitly select their owner
      new ResponseCache({ minimalMode: true })
    }).toThrow('Response cache requires a source route')
  })

  it('passes the source route to both reads and regeneration writes', async () => {
    const cache = new ResponseCache({ minimalMode: false, route })
    const incrementalCache = mockIncrementalCache()
    await cache.get('/test', async () => makeCacheEntry('generated'), {
      routeKind: RouteKind.APP_PAGE,
      incrementalCache,
    })
    expect(incrementalCache.get).toHaveBeenCalledWith('/test', {
      kind: IncrementalCacheKind.APP_PAGE,
      route,
      isFallback: false,
      isRoutePPREnabled: false,
    })
    expect(incrementalCache.set).toHaveBeenCalledWith(
      '/test',
      expect.any(Object),
      expect.objectContaining({ route })
    )
  })

  it('uses an explicit image context without a source route', async () => {
    const cache = new ResponseCache({ minimalMode: false, route: 'image' })
    const incrementalCache = mockIncrementalCache()
    await cache.get(
      'image-key',
      async () => ({
        value: {
          kind: CachedRouteKind.IMAGE,
          buffer: Buffer.from('image'),
          etag: 'etag',
          upstreamEtag: 'upstream-etag',
          extension: 'png',
        },
        cacheControl: { revalidate: 60, expire: undefined },
      }),
      {
        routeKind: RouteKind.IMAGE,
        incrementalCache,
      }
    )
    expect(incrementalCache.get).toHaveBeenCalledWith('image-key', {
      kind: IncrementalCacheKind.IMAGE,
      isFallback: false,
    })
    expect(incrementalCache.set).toHaveBeenCalledWith(
      'image-key',
      expect.objectContaining({ kind: CachedRouteKind.IMAGE }),
      {
        kind: IncrementalCacheKind.IMAGE,
        isFallback: false,
        cacheControl: { revalidate: 60, expire: undefined },
      }
    )
  })

  it.each(['throw', 'return'])(
    'keeps ownership when extending a previous entry after a %s failure',
    async (failureMode) => {
      const cache = new ResponseCache({ minimalMode: false, route })
      const incrementalCache = mockIncrementalCache()
      const previous = await fromResponseCacheEntry(makeCacheEntry('cached'))
      incrementalCache.get.mockResolvedValue(previous)
      const failure: PrerenderFailure = {
        error: new Error('regeneration failed'),
        result: RenderResult.fromStatic(
          'error boundary',
          HTML_CONTENT_TYPE_HEADER
        ),
      }
      const result = cache.get(
        '/test',
        async () => {
          if (failureMode === 'throw') {
            throw failure.error
          }
          return failure
        },
        {
          routeKind: RouteKind.APP_PAGE,
          incrementalCache,
          isOnDemandRevalidate: true,
        }
      )
      if (failureMode === 'throw') {
        await expect(result).rejects.toThrow('regeneration failed')
      } else {
        await expect(result).resolves.toBe(failure)
      }
      expect(incrementalCache.set).toHaveBeenCalledWith(
        '/test',
        previous.value,
        expect.objectContaining({
          route,
          cacheControl: { revalidate: 30, expire: undefined },
        })
      )
      expect(incrementalCache.set.mock.calls[0][2]).not.toHaveProperty(
        'isRetainedAfterFailure'
      )
    }
  )

  it('marks an image retained after a failed revalidation', async () => {
    const cache = new ResponseCache({ minimalMode: false, route: 'image' })
    const incrementalCache = mockIncrementalCache()
    const previous = {
      value: {
        kind: CachedRouteKind.IMAGE,
        buffer: Buffer.from('image'),
        etag: 'etag',
        upstreamEtag: 'upstream-etag',
        extension: 'png',
      },
      cacheControl: { revalidate: 14400, expire: undefined },
      isStale: true,
    }
    incrementalCache.get.mockResolvedValue(previous)

    const result = await cache.get(
      'image-key',
      async () => {
        throw new Error('upstream responded 403')
      },
      { routeKind: RouteKind.IMAGE, incrementalCache }
    )
    expect(result).toMatchObject({ isStale: true, value: previous.value })

    await new Promise((r) => setTimeout(r, 0))
    expect(incrementalCache.set).toHaveBeenCalledWith(
      'image-key',
      previous.value,
      {
        kind: IncrementalCacheKind.IMAGE,
        isFallback: false,
        cacheControl: { revalidate: 30, expire: undefined },
        isRetainedAfterFailure: true,
      }
    )
  })

  describe('minimal mode LRU population for batched invocations', () => {
    it('should populate LRU for all batched invocationIDs, not just the winner', async () => {
      const cache = new ResponseCache({ minimalMode: true, route })
      const incrementalCache = mockIncrementalCache()

      let renderCount = 0
      let resolveRender: () => void
      const renderStarted = new Promise<void>((r) => {
        resolveRender = r
      })

      const responseGenerator = jest.fn(async () => {
        renderCount++
        if (renderCount === 1) {
          resolveRender()
          await new Promise((r) => setTimeout(r, 50))
        }
        return makeCacheEntry(`render-${renderCount}`)
      })

      const promiseA = cache.get('/test', responseGenerator, {
        routeKind: RouteKind.APP_PAGE,
        incrementalCache,
        invocationID: 'invocation-a',
      })

      await renderStarted

      const promiseB = cache.get('/test', responseGenerator, {
        routeKind: RouteKind.APP_PAGE,
        incrementalCache,
        invocationID: 'invocation-b',
      })

      const [resultA, resultB] = await Promise.all([promiseA, promiseB])

      expect(renderCount).toBe(1)
      expect(resultA).not.toBeNull()
      expect(resultB).not.toBeNull()

      // Follow-up request for invocation-b should hit the LRU
      const followUpB = await cache.get('/test', responseGenerator, {
        routeKind: RouteKind.APP_PAGE,
        incrementalCache,
        invocationID: 'invocation-b',
      })

      expect(renderCount).toBe(1)
      expect(followUpB).not.toBeNull()
    })

    it('shares an in-flight failure across invocations but retries for a later invocation', async () => {
      const cache = new ResponseCache({ minimalMode: true, route })
      const incrementalCache = mockIncrementalCache()
      const context = { routeKind: RouteKind.APP_PAGE, incrementalCache }

      let startRender: () => void
      const renderStarted = new Promise<void>((resolve) => {
        startRender = resolve
      })
      let finishRender!: () => void
      const renderPending = new Promise<void>((resolve) => {
        finishRender = resolve
      })

      const failure: PrerenderFailure = {
        error: new Error('Invocation A failed'),
        result: RenderResult.fromStatic(
          '<p>Error boundary</p>',
          HTML_CONTENT_TYPE_HEADER
        ),
      }
      const successfulEntry = makeCacheEntry('<p>Invocation C succeeded</p>')
      const failedGenerator = jest.fn(async () => {
        startRender()
        await renderPending
        return failure
      })
      const successfulGenerator = jest.fn(async () => successfulEntry)

      const invocationA = cache.get('/test', failedGenerator, {
        ...context,
        invocationID: 'invocation-a',
      })
      await renderStarted

      const invocationB = cache.get('/test', successfulGenerator, {
        ...context,
        invocationID: 'invocation-b',
      })
      finishRender()

      const [resultA, resultB] = await Promise.all([invocationA, invocationB])
      expect(resultA).toBe(failure)
      expect(resultB).toBe(failure)
      expect(successfulGenerator).not.toHaveBeenCalled()

      for (const invocationID of ['invocation-a', 'invocation-b']) {
        const followUp = await cache.get('/test', successfulGenerator, {
          ...context,
          invocationID,
        })
        expect(followUp).toBe(failure)
      }
      expect(successfulGenerator).not.toHaveBeenCalled()

      const resultC = await cache.get('/test', successfulGenerator, {
        ...context,
        invocationID: 'invocation-c',
      })
      expect(resultC).toMatchObject(successfulEntry)
      expect(failedGenerator).toHaveBeenCalledTimes(1)
      expect(successfulGenerator).toHaveBeenCalledTimes(1)
      expect(incrementalCache.set).not.toHaveBeenCalled()
    })

    it('should use TTL-based LRU when invocationID is absent', async () => {
      const cache = new ResponseCache({ minimalMode: true, route })
      const incrementalCache = mockIncrementalCache()

      let renderCount = 0
      const responseGenerator = jest.fn(async () => {
        renderCount++
        return makeCacheEntry(`render-${renderCount}`)
      })

      await cache.get('/test', responseGenerator, {
        routeKind: RouteKind.APP_PAGE,
        incrementalCache,
      })

      const followUp = await cache.get('/test', responseGenerator, {
        routeKind: RouteKind.APP_PAGE,
        incrementalCache,
      })

      expect(renderCount).toBe(1)
      expect(followUp).not.toBeNull()
    })
  })

  describe('abort signals', () => {
    it('aborts the response generator when the caller aborts', async () => {
      const cache = new ResponseCache({ minimalMode: false, route })
      const incrementalCache = mockIncrementalCache()
      const previous = await fromResponseCacheEntry(makeCacheEntry('cached'))
      // An expired entry is revalidated before responding, like a miss
      incrementalCache.get.mockResolvedValue({ ...previous, isStale: -1 })

      const generator = jest.fn(
        ({ signal }: { signal?: AbortSignal }) =>
          new Promise<never>((_, reject) => {
            signal!.addEventListener('abort', () => reject(signal!.reason))
          })
      )
      const a = new AbortController()
      const result = cache.get('/test', generator, {
        routeKind: RouteKind.APP_PAGE,
        incrementalCache,
        signal: a.signal,
      })
      await new Promise((r) => setTimeout(r, 0))
      expect(generator).toHaveBeenCalledTimes(1)

      a.abort(new Error('left'))
      await expect(result).rejects.toThrow('left')

      // An abort isn't a failure, so the expired entry isn't extended
      await new Promise((r) => setTimeout(r, 0))
      expect(incrementalCache.set).not.toHaveBeenCalled()
    })

    it("doesn't abort a revalidation after responding with a stale entry", async () => {
      const cache = new ResponseCache({ minimalMode: false, route })
      const incrementalCache = mockIncrementalCache()
      const previous = await fromResponseCacheEntry(makeCacheEntry('cached'))
      incrementalCache.get.mockResolvedValue({ ...previous, isStale: true })

      let finishRevalidation!: (signal: AbortSignal | undefined) => void
      const revalidated = new Promise<AbortSignal | undefined>((r) => {
        finishRevalidation = r
      })
      const generator = jest.fn(async ({ signal }) => {
        finishRevalidation(signal)
        return makeCacheEntry('revalidated')
      })

      const a = new AbortController()
      const result = await cache.get('/test', generator, {
        routeKind: RouteKind.APP_PAGE,
        incrementalCache,
        signal: a.signal,
      })
      expect(result).toMatchObject({ isStale: true })
      a.abort()

      expect(await revalidated).toBeUndefined()
      expect(generator).toHaveBeenCalledTimes(1)
    })
  })
})
