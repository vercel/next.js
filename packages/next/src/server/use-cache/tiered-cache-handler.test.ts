/**
 * @jest-environment node
 */

import type { CacheEntry, CacheHandler } from '../lib/cache-handlers/types'
import { createTieredCacheHandler } from './tiered-cache-handler'

type FakeCacheHandler = {
  handler: CacheHandler
  store: Map<string, CacheEntry>
  setCalls: CacheEntry[]
}

function createFakeCacheHandler(options?: {
  get?: (
    cacheKey: string,
    softTags: string[]
  ) => Promise<CacheEntry | undefined>
}): FakeCacheHandler {
  const store = new Map<string, CacheEntry>()
  const setCalls: CacheEntry[] = []

  const handler: CacheHandler = {
    async get(cacheKey, softTags) {
      if (options?.get) {
        return options.get(cacheKey, softTags)
      }
      return store.get(cacheKey)
    },
    async set(cacheKey, pendingEntry) {
      const entry = await pendingEntry
      setCalls.push(entry)
      store.set(cacheKey, entry)
    },
    async refreshTags() {},
    async getExpiration() {
      return 0
    },
    async updateTags() {},
  }

  return { handler, store, setCalls }
}

function createEntry(text: string, timestamp: number): CacheEntry {
  return {
    value: new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text))
        controller.close()
      },
    }),
    tags: [],
    stale: 60,
    timestamp,
    expire: 120,
    revalidate: 60,
  }
}

function createCancellableEntry(
  text: string,
  timestamp: number
): {
  entry: CacheEntry
  wasCancelled: () => boolean
} {
  let cancelled = false
  const entry: CacheEntry = {
    value: new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode(text))
      },
      cancel() {
        cancelled = true
      },
    }),
    tags: [],
    stale: 60,
    timestamp,
    expire: 120,
    revalidate: 60,
  }
  return { entry, wasCancelled: () => cancelled }
}

function createDeferred<T>(): {
  promise: Promise<T>
  resolve: (value: T) => void
} {
  let resolve: (value: T) => void = () => {}
  const promise = new Promise<T>((res) => {
    resolve = res
  })
  return { promise, resolve }
}

async function flushAsyncWork(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

describe('createTieredCacheHandler', () => {
  const now = performance.timeOrigin + performance.now()

  it('does not evict a newer front entry when a reconcile observes a backing miss', async () => {
    const oldFront = createEntry('old front', now - 20)
    const newWrite = createEntry('new write', now)

    const front = createFakeCacheHandler()
    front.store.set('key', oldFront)

    const backingGet = createDeferred<CacheEntry | undefined>()
    const backing = createFakeCacheHandler({
      get: () => backingGet.promise,
    })

    const tiered = createTieredCacheHandler(front.handler, backing.handler)

    // A cache hit starts a background reconcile that waits on the backing.
    expect(await tiered.get('key', [])).toBe(oldFront)

    // A newer write lands while the reconcile is still waiting.
    await tiered.set('key', Promise.resolve(newWrite))

    // The backing has no entry for the key. The reconcile must not evict the
    // newer front entry with an expired copy of the entry it read earlier.
    backingGet.resolve(undefined)
    await flushAsyncWork()

    expect(front.store.get('key')).toBe(newWrite)
    expect(front.setCalls).toHaveLength(1)
  })

  it('does not roll back a newer front entry to an older backing entry', async () => {
    const oldFront = createEntry('old front', now - 20)
    const staleBacking = createCancellableEntry('stale backing', now - 10)
    const newWrite = createEntry('new write', now)

    const front = createFakeCacheHandler()
    front.store.set('key', oldFront)

    const backingGet = createDeferred<CacheEntry | undefined>()
    const backing = createFakeCacheHandler({
      get: () => backingGet.promise,
    })

    const tiered = createTieredCacheHandler(front.handler, backing.handler)

    expect(await tiered.get('key', [])).toBe(oldFront)

    await tiered.set('key', Promise.resolve(newWrite))

    // The backing returns an entry that is newer than the front entry the
    // reconcile started with, but older than the write that landed meanwhile.
    backingGet.resolve(staleBacking.entry)
    await flushAsyncWork()

    expect(front.store.get('key')).toBe(newWrite)
    expect(front.setCalls).toHaveLength(1)
    expect(staleBacking.wasCancelled()).toBe(true)
  })

  it('does not mirror an older backing entry over a newer write', async () => {
    const staleBacking = createEntry('stale backing', now - 10)
    const newWrite = createEntry('new write', now)

    const front = createFakeCacheHandler()
    const backingGet = createDeferred<CacheEntry | undefined>()
    const backing = createFakeCacheHandler({
      get: () => backingGet.promise,
    })

    const tiered = createTieredCacheHandler(front.handler, backing.handler)

    // A front miss falls through to the backing, capturing the pre-write
    // generation before the backing read starts.
    const getPromise = tiered.get('key', [])
    await flushAsyncWork()

    await tiered.set('key', Promise.resolve(newWrite))

    backingGet.resolve(staleBacking)
    const served = await getPromise
    await flushAsyncWork()

    expect(served).toBe(staleBacking)
    expect(front.store.get('key')).toBe(newWrite)
    expect(front.setCalls).toHaveLength(1)
  })

  it('evicts the front entry when the backing misses with no intervening write', async () => {
    const oldFront = createEntry('old front', now - 20)

    const front = createFakeCacheHandler()
    front.store.set('key', oldFront)

    const backing = createFakeCacheHandler({
      get: async () => undefined,
    })

    const tiered = createTieredCacheHandler(front.handler, backing.handler)

    expect(await tiered.get('key', [])).toBe(oldFront)
    await flushAsyncWork()

    const evicted = front.store.get('key')
    expect(evicted?.expire).toBe(-1)
    expect(front.setCalls).toHaveLength(1)
  })
})
