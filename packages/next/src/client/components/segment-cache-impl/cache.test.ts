import { HasLoadingBoundary } from '../../../server/app-render/types'
import {
  ROOT_SEGMENT_CACHE_KEY,
  ROOT_SEGMENT_REQUEST_KEY,
} from '../../../shared/lib/segment-cache/segment-value-encoding'
import { FetchStrategy, PrefetchPriority } from '../segment-cache'
import {
  createDetachedSegmentCacheEntry,
  EntryStatus,
  fetchSegmentOnCacheMiss,
  fetchSegmentPrefetchesUsingDynamicRequest,
  upgradeToPendingSegment,
  type FulfilledRouteCacheEntry,
  type RouteTree,
} from './cache'
import { createCacheKey } from './cache-key'
import type { PrefetchTask } from './scheduler'

const origin = 'http://localhost:3000'

// The key of the prefetched link, on the page's own origin.
const routeKey = createCacheKey(`${origin}/page`, null)

const tree: RouteTree = {
  cacheKey: ROOT_SEGMENT_CACHE_KEY,
  requestKey: ROOT_SEGMENT_REQUEST_KEY,
  segment: '',
  param: null,
  slots: null,
  isRootLayout: true,
  hasLoadingBoundary: HasLoadingBoundary.SubtreeHasNoLoadingBoundary,
}

function createRoute(canonicalUrl: string): FulfilledRouteCacheEntry {
  return {
    status: EntryStatus.Fulfilled,
    blockedTasks: null,
    canonicalUrl,
    renderedSearch: routeKey.search,
    tree,
    head: null,
    isHeadPartial: false,
    isPPREnabled: true,
    staleAt: Date.now() + 60 * 1000,
    couldBeIntercepted: false,
    TODO_metadataStatus: EntryStatus.Empty,
    TODO_isHeadDynamic: false,
    keypath: null,
    next: null,
    prev: null,
    size: 0,
  }
}

const task: PrefetchTask = {
  key: routeKey,
  treeAtTimeOfPrefetch: ['', {}],
  cacheVersion: 0,
  fetchStrategy: FetchStrategy.Full,
  sortId: 0,
  priority: PrefetchPriority.Default,
  phase: 0,
  hasBackgroundWork: false,
  isCanceled: false,
  onInvalidate: null,
  _heapIndex: -1,
}

// Both requests answer with an error, which the cache records as a miss. The
// tests only read which URL was requested.
const fetchMock = jest.fn(async (_input: RequestInfo | URL) => Response.error())

function requestedUrl(): URL {
  expect(fetchMock).toHaveBeenCalledTimes(1)
  const url = new URL(String(fetchMock.mock.calls[0][0]))
  // Added to every request by the client; not part of the canonical URL.
  url.searchParams.delete('_rsc')
  return url
}

describe('segment prefetch request URLs', () => {
  const originalFetch = globalThis.fetch

  beforeAll(() => {
    Object.defineProperty(globalThis, 'location', {
      value: new URL(routeKey.href),
      configurable: true,
    })
    globalThis.fetch = fetchMock
  })

  afterAll(() => {
    Reflect.deleteProperty(globalThis, 'location')
    globalThis.fetch = originalFetch
  })

  beforeEach(() => {
    fetchMock.mockClear()
  })

  describe.each([
    [
      'fetchSegmentOnCacheMiss',
      (canonicalUrl: string) =>
        fetchSegmentOnCacheMiss(
          createRoute(canonicalUrl),
          upgradeToPendingSegment(
            createDetachedSegmentCacheEntry(Date.now() + 60 * 1000),
            FetchStrategy.PPR
          ),
          routeKey,
          tree
        ),
    ],
    [
      'fetchSegmentPrefetchesUsingDynamicRequest',
      (canonicalUrl: string) =>
        fetchSegmentPrefetchesUsingDynamicRequest(
          task,
          createRoute(canonicalUrl),
          FetchStrategy.Full,
          ['', {}],
          new Map()
        ),
    ],
  ])('%s', (_name, request) => {
    it('requests a canonical URL that starts with two slashes as a path on the current origin', async () => {
      await request('//other.example/page?a=1')

      const url = requestedUrl()
      expect(url.origin).toBe(origin)
      expect(url.pathname).toBe('//other.example/page')
      expect(url.search).toBe('?a=1')
    })

    it('requests an ordinary path with its query string unchanged', async () => {
      await request('/page?a=1&b=2')

      expect(requestedUrl().href).toBe(`${origin}/page?a=1&b=2`)
    })
  })
})
