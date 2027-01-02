/**
 * @jest-environment node
 */

import { AsyncLocalStorage } from 'node:async_hooks'
import { runInNewContext } from 'node:vm'
import { setFlagsFromString } from 'node:v8'
import { createDefaultCacheHandler } from './default'
import type { CacheEntry, CacheHandler } from './types'
import { tagsManifest } from '../incremental-cache/tags-manifest.external'

setFlagsFromString('--expose-gc')
const forceGarbageCollection = runInNewContext('gc') as () => void

describe('default use cache handler', () => {
  const updatedTag = 'default-handler-update-tags'

  afterEach(() => {
    tagsManifest.delete(updatedTag)
    jest.restoreAllMocks()
  })

  /**
   * These tests guard the handler against retaining the request that filled or
   * read an entry. Whether a regression here fails depends on the
   * `AsyncLocalStorage` implementation of the environment:
   *
   * - Node 20 and 22 attach the active store to every promise, so a retained
   *   stream keeps the store reachable, and these tests fail on a regression.
   * - Node 24 and later use `AsyncContextFrame`, and these tests pass with or
   *   without the retention.
   *
   * CI runs Node 20.9, so the guard holds there. A regression is invisible to a
   * developer who runs the suite on Node 24 or later.
   */

  it('does not retain the async context that populated an entry', async () => {
    const handler = createDefaultCacheHandler(1024 * 1024)
    const requestStoreRef = await runInRequestContext(() =>
      populateCache(handler)
    )

    await expectCollected(requestStoreRef)

    expect(await readCache(handler)).toBe('cached value')
  })

  it('does not retain the async context that read an entry', async () => {
    const handler = createDefaultCacheHandler(1024 * 1024)
    await populateCache(handler)

    const requestStoreRef = await runInRequestContext(async () => {
      expect(await readCache(handler)).toBe('cached value')
    })

    await expectCollected(requestStoreRef)
  })

  it('misses immediately after updateTags when the clock has a fractional part', async () => {
    const timeOrigin = performance.timeOrigin
    // Choose performance.now() so that timeOrigin + performance.now() has a
    // fractional part of 0.6. Rounding that clock would push the tag's
    // expiration 0.4 ms into the future, while the unrounded clock used by
    // areTagsExpired treats it as already reached.
    const nowOffset = 1000 + ((0.6 - (timeOrigin % 1) + 1) % 1)
    jest.spyOn(performance, 'now').mockReturnValue(nowOffset)

    const handler = createDefaultCacheHandler(1024 * 1024)
    const entry = createEntry('cached value', timeOrigin + nowOffset - 100)
    entry.tags = [updatedTag]

    await handler.set('key', Promise.resolve(entry))
    expect(await readCache(handler)).toBe('cached value')

    await handler.updateTags([updatedTag])

    expect(await handler.get('key', [])).toBeUndefined()
  })

  it('keeps the newest entry when concurrent sets finish out of order', async () => {
    const handler = createDefaultCacheHandler(1024 * 1024)
    const now = performance.timeOrigin + performance.now()

    let resolveOlder: (entry: CacheEntry) => void = () => {}
    const olderPending = new Promise<CacheEntry>((resolve) => {
      resolveOlder = resolve
    })

    const olderSet = handler.set('key', olderPending)
    const newerSet = handler.set(
      'key',
      Promise.resolve(createEntry('newer value', now))
    )

    // The newer write finishes first, then the older write finishes and must
    // not overwrite it.
    await newerSet
    resolveOlder(createEntry('older value', now - 10))
    await olderSet

    expect(await readCache(handler)).toBe('newer value')
  })

  it('waits for the newest pending set when an older set finishes first', async () => {
    const handler = createDefaultCacheHandler(1024 * 1024)
    const now = performance.timeOrigin + performance.now()

    let resolveOlder: (entry: CacheEntry) => void = () => {}
    let resolveNewer: (entry: CacheEntry) => void = () => {}
    const olderPending = new Promise<CacheEntry>((resolve) => {
      resolveOlder = resolve
    })
    const newerPending = new Promise<CacheEntry>((resolve) => {
      resolveNewer = resolve
    })

    const olderSet = handler.set('key', olderPending)
    const newerSet = handler.set('key', newerPending)

    // The older set finishes while the newer one is still pending.
    resolveOlder(createEntry('older value', now - 10))
    await olderSet

    let resolved = false
    const getPromise = handler.get('key', []).then((entry) => {
      resolved = true
      return entry
    })

    await flushMicrotasks()
    expect(resolved).toBe(false)

    resolveNewer(createEntry('newer value', now))
    const entry = await getPromise

    if (!entry) {
      throw new Error('Expected a cache entry')
    }
    expect(await new Response(entry.value).text()).toBe('newer value')

    await newerSet
  })
})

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

async function flushMicrotasks(): Promise<void> {
  for (let i = 0; i < 5; i++) {
    await new Promise<void>((resolve) => setImmediate(resolve))
  }
}

async function runInRequestContext(
  callback: () => Promise<void>
): Promise<WeakRef<object>> {
  const requestStorage = new AsyncLocalStorage<object>()
  let requestStoreRef: WeakRef<object> | undefined

  await requestStorage.run({ requestId: 'request' }, async () => {
    const requestStore = requestStorage.getStore()

    if (!requestStore) {
      throw new Error('Expected a request store')
    }

    requestStoreRef = new WeakRef(requestStore)
    await callback()
  })

  if (!requestStoreRef) {
    throw new Error('Expected a request store reference')
  }

  return requestStoreRef
}

async function populateCache(handler: CacheHandler): Promise<void> {
  const entry: CacheEntry = {
    value: new ReadableStream({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('cached value'))
        controller.close()
      },
    }),
    tags: [],
    stale: 60,
    timestamp: Date.now(),
    expire: 120,
    revalidate: 60,
  }

  await handler.set('key', Promise.resolve(entry))
}

async function readCache(handler: CacheHandler): Promise<string> {
  const entry = await handler.get('key', [])
  if (!entry) {
    throw new Error('Expected a cache entry')
  }

  return new Response(entry.value).text()
}

async function expectCollected(ref: WeakRef<object>): Promise<void> {
  for (let attempt = 0; attempt < 10; attempt++) {
    forceGarbageCollection()
    await new Promise<void>((resolve) => setImmediate(resolve))
  }

  expect(ref.deref()).toBeUndefined()
}
