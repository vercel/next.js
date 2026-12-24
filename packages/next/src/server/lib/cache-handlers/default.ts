/**
 * This is the default "use cache" handler it defaults to an in-memory store.
 * In-memory caches are fragile and should not use stale-while-revalidate
 * semantics on the caches because it's not worth warming up an entry that's
 * likely going to get evicted before we get to use it anyway. However, we also
 * don't want to reuse a stale entry for too long so stale entries should be
 * considered expired/missing in such cache handlers.
 *
 * The dev server (`next dev`) is the exception: to keep reloads fast it serves
 * stale entries until they expire, relying on the wrapper's
 * stale-while-revalidate path to warm a fresh entry in the background. See
 * `get` for where this branches.
 */

import { LRUCache } from '../lru-cache'
import type { CacheEntry, CacheHandler } from './types'
import {
  areTagsExpired,
  areTagsStale,
  tagsManifest,
  type TagManifestEntry,
} from '../incremental-cache/tags-manifest.external'
import { MIN_PRERENDERABLE_EXPIRE } from '../../use-cache/constants'
import {
  streamFromBuffer,
  streamToBuffer,
} from '../../stream-utils/node-web-streams-helper'

export const DEFAULT_CACHE_GET_SYNC = Symbol.for('next.defaultCache.getSync')
export const DEFAULT_CACHE_SET_BUFFER = Symbol.for(
  'next.defaultCache.setBuffer'
)
export const DEFAULT_CACHE_PENDING_SET = Symbol.for(
  'next.defaultCache.pendingSet'
)
export const DEFAULT_CACHE_NOOP_REFRESH_TAGS = Symbol.for(
  'next.defaultCache.noopRefreshTags'
)
export const DEFAULT_CACHE_GET_EXPIRATION_SYNC = Symbol.for(
  'next.defaultCache.getExpirationSync'
)

export type DefaultCacheSyncHit = {
  readonly entry: Omit<CacheEntry, 'value'>
  readonly rawBuffer: Buffer
}

export interface DefaultCacheHandlerWithFastPath extends CacheHandler {
  [DEFAULT_CACHE_GET_SYNC]?: (
    cacheKey: string
  ) => DefaultCacheSyncHit | typeof DEFAULT_CACHE_PENDING_SET | undefined
  [DEFAULT_CACHE_SET_BUFFER]?: (
    cacheKey: string,
    entryMetadata: Omit<CacheEntry, 'value'>,
    rawBuffer: Buffer
  ) => void
  [DEFAULT_CACHE_NOOP_REFRESH_TAGS]?: true
  [DEFAULT_CACHE_GET_EXPIRATION_SYNC]?: (tags: string[]) => number
}

type PrivateCacheEntry = {
  entry: Omit<CacheEntry, 'value'>
  value: Buffer

  // For the default cache we store errored cache
  // entries and allow them to be used up to 3 times
  // after that we want to dispose it and try for fresh

  // If an entry is errored we return no entry
  // three times so that we retry hitting origin (MISS)
  // and then if it still fails to set after the third we
  // return the errored content and use expiration of
  // Math.min(30, entry.expiration)
  isErrored: boolean
  errorRetryCount: number

  // compute size on set since we need to read size
  // of the ReadableStream for LRU evicting
  size: number
}

export function createDefaultCacheHandler(
  maxSize: number
): DefaultCacheHandlerWithFastPath {
  // If the max size is 0, return a cache handler that doesn't cache anything,
  // this avoids an unnecessary LRUCache instance and potential memory
  // allocation.
  if (maxSize === 0) {
    const noopHandler: DefaultCacheHandlerWithFastPath = {
      get: () => Promise.resolve(undefined),
      set: () => Promise.resolve(),
      refreshTags: () => Promise.resolve(),
      getExpiration: () => Promise.resolve(0),
      updateTags: () => Promise.resolve(),
    }
    // Define internal fast-path hooks as non-enumerable so custom handlers
    // wrapping the default handler with `{ ...defaultCacheHandler }` never
    // accidentally inherit them and bypass overridden methods.
    Object.defineProperties(noopHandler, {
      [DEFAULT_CACHE_GET_SYNC]: {
        value: () => undefined,
        enumerable: false,
      },
      [DEFAULT_CACHE_SET_BUFFER]: {
        value: () => {},
        enumerable: false,
      },
      [DEFAULT_CACHE_NOOP_REFRESH_TAGS]: {
        value: true,
        enumerable: false,
      },
      [DEFAULT_CACHE_GET_EXPIRATION_SYNC]: {
        value: () => 0,
        enumerable: false,
      },
    })
    return noopHandler
  }

  const memoryCache = new LRUCache<PrivateCacheEntry>(
    maxSize,
    (entry, cacheKey) => entry.size + cacheKey.length
  )
  const pendingSets = new Map<string, Promise<void>>()

  const debug = process.env.NEXT_PRIVATE_DEBUG_CACHE
    ? console.debug.bind(console, 'DefaultCacheHandler:')
    : undefined

  function lookupMemoryEntry(
    cacheKey: string
  ): DefaultCacheSyncHit | undefined {
    const privateEntry = memoryCache.get(cacheKey)

    if (!privateEntry) {
      debug?.('get', cacheKey, 'not found')
      return undefined
    }

    const entry = privateEntry.entry

    if (entry.expire < 0) {
      debug?.('get', cacheKey, 'evicted')
      return undefined
    }

    const maxAgeSeconds = process.env.__NEXT_DEV_SERVER
      ? Math.max(entry.expire, MIN_PRERENDERABLE_EXPIRE)
      : entry.revalidate

    if (
      performance.timeOrigin + performance.now() >
      entry.timestamp + maxAgeSeconds * 1000
    ) {
      debug?.('get', cacheKey, 'expired')
      return undefined
    }

    let revalidate = entry.revalidate

    if (areTagsExpired(entry.tags, entry.timestamp)) {
      debug?.('get', cacheKey, 'had expired tag')
      return undefined
    }

    if (areTagsStale(entry.tags, entry.timestamp)) {
      debug?.('get', cacheKey, 'had stale tag')
      revalidate = -1
    }

    debug?.('get', cacheKey, 'found', {
      tags: entry.tags,
      timestamp: entry.timestamp,
      expire: entry.expire,
      revalidate,
      stale: entry.stale,
    })

    return {
      entry: revalidate === entry.revalidate ? entry : { ...entry, revalidate },
      rawBuffer: privateEntry.value,
    }
  }

  function getExpirationSync(tags: string[]): number {
    let expiration = 0
    for (let i = 0; i < tags.length; i++) {
      const entry = tagsManifest.get(tags[i])
      if (entry && entry.expired && entry.expired > expiration) {
        expiration = entry.expired
      }
    }
    debug?.('getExpiration', { tags, expiration })
    return expiration
  }

  const handler: DefaultCacheHandlerWithFastPath = {
    async get(cacheKey) {
      const pendingPromise = pendingSets.get(cacheKey)

      if (pendingPromise) {
        debug?.('get', cacheKey, 'pending')
        await pendingPromise
      }

      const hit = lookupMemoryEntry(cacheKey)
      if (!hit) {
        return undefined
      }

      return {
        ...hit.entry,
        value: streamFromBuffer(hit.rawBuffer),
      }
    },

    async set(cacheKey, pendingEntry) {
      debug?.('set', cacheKey, 'start')

      let resolvePending: () => void = () => {}
      const pendingPromise = new Promise<void>((resolve) => {
        resolvePending = resolve
      })
      pendingSets.set(cacheKey, pendingPromise)

      const entry = await pendingEntry

      try {
        // In production an `expire: 0` entry is dynamic: the "use cache"
        // wrapper regenerates it on every read instead of serving the stored
        // copy, so persisting it would be a wasted write of a value that is
        // never served back. Skip storing it so the next read is a plain miss.
        // The dev server keeps it, because its minimum retention serves the
        // previously cached value across reloads. The `finally` below still
        // resolves the pending set.
        if (!process.env.__NEXT_DEV_SERVER && entry.expire === 0) {
          debug?.('set', cacheKey, 'skipped dynamic entry')
          return
        }

        const value = await streamToBuffer(entry.value)
        const { value: _, ...entryMetadata } = entry

        memoryCache.set(cacheKey, {
          entry: entryMetadata,
          value,
          isErrored: false,
          errorRetryCount: 0,
          size: value.byteLength,
        })

        debug?.('set', cacheKey, 'done')
      } catch (err) {
        // TODO: store partial buffer with error after we retry 3 times
        debug?.('set', cacheKey, 'failed', err)
      } finally {
        resolvePending()
        pendingSets.delete(cacheKey)
      }
    },

    async refreshTags() {
      // Nothing to do for an in-memory cache handler.
    },

    async getExpiration(tags) {
      return getExpirationSync(tags)
    },

    async updateTags(tags, durations) {
      const now = Math.round(performance.timeOrigin + performance.now())
      debug?.('updateTags', { tags, timestamp: now })

      for (const tag of tags) {
        // TODO: update file-system-cache?
        const existingEntry = tagsManifest.get(tag) || {}

        if (durations) {
          // Use provided durations directly
          const updates: TagManifestEntry = { ...existingEntry }

          // mark as stale immediately
          updates.stale = now

          if (durations.expire !== undefined) {
            updates.expired = now + durations.expire * 1000 // Convert seconds to ms
          }

          tagsManifest.set(tag, updates)
        } else {
          // Update expired field for immediate expiration (default behavior when no durations provided)
          tagsManifest.set(tag, { ...existingEntry, expired: now })
        }
      }
    },
  }

  // Define internal fast-path hooks as non-enumerable so custom handlers
  // wrapping the default handler with `{ ...defaultCacheHandler }` never
  // accidentally inherit them and bypass overridden methods.
  Object.defineProperties(handler, {
    [DEFAULT_CACHE_GET_SYNC]: {
      value(cacheKey: string) {
        if (pendingSets.has(cacheKey)) {
          return DEFAULT_CACHE_PENDING_SET
        }
        return lookupMemoryEntry(cacheKey)
      },
      enumerable: false,
    },
    [DEFAULT_CACHE_SET_BUFFER]: {
      value(
        cacheKey: string,
        entryMetadata: Omit<CacheEntry, 'value'>,
        rawBuffer: Buffer
      ) {
        if (!process.env.__NEXT_DEV_SERVER && entryMetadata.expire === 0) {
          debug?.('set', cacheKey, 'skipped dynamic entry')
          return
        }
        memoryCache.set(cacheKey, {
          entry: entryMetadata,
          value: rawBuffer,
          isErrored: false,
          errorRetryCount: 0,
          size: rawBuffer.byteLength,
        })
      },
      enumerable: false,
    },
    [DEFAULT_CACHE_NOOP_REFRESH_TAGS]: {
      value: true,
      enumerable: false,
    },
    [DEFAULT_CACHE_GET_EXPIRATION_SYNC]: {
      value: getExpirationSync,
      enumerable: false,
    },
  })

  return handler
}
