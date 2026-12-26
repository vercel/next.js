import { InvariantError } from '../../shared/lib/invariant-error'
import { LRUCache } from '../lib/lru-cache'
import type { CachedFetchValue } from '../response-cache/types'
import {
  type UseCacheCacheStore,
  type FetchCacheStore,
  type EncryptedBoundArgsCacheStore,
  serializeUseCacheCacheStore,
  type DecryptedBoundArgsCacheStore,
  type ImageResponseCacheStore,
  type UseCacheCacheStoreSerialized,
} from './cache-store'
import type { CollectedCacheResult } from '../use-cache/use-cache-wrapper'

/**
 * An immutable version of the resume data cache used during rendering.
 * This cache is read-only and cannot be modified once created.
 */
export interface RenderResumeDataCache {
  /**
   * Discriminator. `false` means this cache is read-only and cannot be filled
   * with new entries. Used by `ResumeDataCache` consumers to narrow the union
   * via standard discriminated-union narrowing (e.g. `if
   * (resumeDataCache.mutable)`).
   */
  readonly mutable: false

  /**
   * A read-only Map store for values cached by the 'use cache' React hook.
   * The 'set' operation is omitted to enforce immutability.
   */
  readonly cache: Omit<UseCacheCacheStore, 'set'>

  /**
   * A read-only Map store for cached fetch responses.
   * The 'set' operation is omitted to enforce immutability.
   */
  readonly fetch: Omit<FetchCacheStore, 'set'>

  /**
   * A read-only Map store for encrypted bound args of inline server functions.
   * The 'set' operation is omitted to enforce immutability.
   */
  readonly encryptedBoundArgs: Omit<EncryptedBoundArgsCacheStore, 'set'>

  /**
   * A read-only Map store for decrypted bound args of inline server functions.
   * This is only intended for in-memory usage during pre-rendering, and must
   * not be persisted in the resume store. The 'set' operation is omitted to
   * enforce immutability.
   */
  readonly decryptedBoundArgs: Omit<DecryptedBoundArgsCacheStore, 'set'>

  /**
   * A read-only in-memory Map store for rendered `ImageResponse` array buffers.
   * This is only intended for in-memory usage during pre-rendering, and must
   * not be persisted in the resume store. The 'set' operation is omitted to
   * enforce immutability.
   */
  readonly imageResponses: Omit<ImageResponseCacheStore, 'set'>
}

/**
 * A mutable version of the resume data cache used during pre-rendering.
 * This cache allows both reading and writing of cached values.
 */
export interface PrerenderResumeDataCache {
  /**
   * Discriminator. `true` means this cache is mutable and can be filled with
   * new entries during this prerender. Used by `ResumeDataCache` consumers to
   * narrow the union via standard discriminated-union narrowing (e.g.
   * `if (resumeDataCache.mutable)`).
   */
  readonly mutable: true

  /**
   * A mutable Map store for values cached by the 'use cache' React hook.
   * Supports both 'get' and 'set' operations to build the cache during
   * pre-rendering.
   */
  readonly cache: UseCacheCacheStore

  /**
   * A mutable Map store for cached fetch responses.
   * Supports both 'get' and 'set' operations to build the cache during
   * pre-rendering.
   */
  readonly fetch: FetchCacheStore

  /**
   * A mutable Map store for encrypted bound args of inline server functions.
   * Supports both 'get' and 'set' operations to build the cache during
   * pre-rendering.
   */
  readonly encryptedBoundArgs: EncryptedBoundArgsCacheStore

  /**
   * A mutable Map store for decrypted bound args of inline server functions.
   * This is only intended for in-memory usage during pre-rendering, and must
   * not be persisted in the resume store. Supports both 'get' and 'set'
   * operations to build the cache during pre-rendering.
   */
  readonly decryptedBoundArgs: DecryptedBoundArgsCacheStore

  /**
   * A mutable in-memory Map store for rendered `ImageResponse` array buffers.
   * Filled during the prospective prerender and read during the final
   * prerender. Never persisted in the resume store.
   */
  readonly imageResponses: ImageResponseCacheStore
}

/**
 * Discriminated union of the two resume data cache flavors. Consumers should
 * narrow via `resumeDataCache.mutable` to access the mutable Map API (only
 * available on `PrerenderResumeDataCache`).
 */
export type ResumeDataCache = RenderResumeDataCache | PrerenderResumeDataCache

type ResumeStoreSerialized = {
  store: {
    cache: {
      [key: string]: any
    }
    fetch: {
      [key: string]: any
    }
    encryptedBoundArgs: {
      [key: string]: string
    }
  }
}

/**
 * Serializes a resume data cache into a JSON string for storage or
 * transmission. Handles 'use cache' values, fetch responses, and encrypted
 * bound args for inline server functions.
 *
 * @param resumeDataCache - The immutable cache to serialize
 * @returns A Promise that resolves to the serialized cache as a JSON string, or
 * 'null' if empty
 */
export async function stringifyResumeDataCache(
  resumeDataCache: ResumeDataCache,
  isCacheComponentsEnabled: boolean
): Promise<string> {
  if (process.env.NEXT_RUNTIME === 'edge') {
    throw new InvariantError(
      '`stringifyResumeDataCache` should not be called in edge runtime.'
    )
  }

  if (resumeDataCache.fetch.size === 0 && resumeDataCache.cache.size === 0) {
    return 'null'
  }

  const json: ResumeStoreSerialized = {
    store: {
      fetch: Object.fromEntries(resumeDataCache.fetch),
      cache: Object.fromEntries(
        (
          await serializeUseCacheCacheStore(
            resumeDataCache.cache.entries(),
            isCacheComponentsEnabled
          )
        ).filter(
          (entry): entry is [string, UseCacheCacheStoreSerialized] =>
            entry !== null
        )
      ),
      encryptedBoundArgs: Object.fromEntries(
        resumeDataCache.encryptedBoundArgs
      ),
    },
  }

  return JSON.stringify(json)
}

export function deflateResumeDataCache(
  serializedResumeDataCache: string
): string {
  if (process.env.NEXT_RUNTIME === 'edge') {
    throw new InvariantError(
      '`deflateResumeDataCache` should not be called in edge runtime.'
    )
  } else {
    if (serializedResumeDataCache === 'null') {
      return serializedResumeDataCache
    }

    // Compress the JSON string using zlib. As the data is already in memory,
    // we use the synchronous deflateSync function.
    const { deflateSync } = require('node:zlib') as typeof import('node:zlib')
    return deflateSync(serializedResumeDataCache).toString('base64')
  }
}

/**
 * Creates a new empty mutable resume data cache for pre-rendering.
 * Initializes fresh Map instances for both the 'use cache' and fetch caches.
 * Used at the start of pre-rendering to begin collecting cached values.
 *
 * @returns A new empty PrerenderResumeDataCache instance
 */
export function createPrerenderResumeDataCache(
  source?: ResumeDataCache
): PrerenderResumeDataCache {
  if (source) {
    return {
      mutable: true,
      cache: new Map(source.cache),
      fetch: new Map(source.fetch),
      encryptedBoundArgs: new Map(source.encryptedBoundArgs),
      decryptedBoundArgs: new Map(source.decryptedBoundArgs),
      imageResponses: new Map(source.imageResponses),
    }
  } else {
    return {
      mutable: true,
      cache: new Map(),
      fetch: new Map(),
      encryptedBoundArgs: new Map(),
      decryptedBoundArgs: new Map(),
      imageResponses: new Map(),
    }
  }
}

type ParsedUseCacheEntry = {
  key: string
  bytes: Buffer
  tags: ReadonlyArray<string>
  stale: number
  timestamp: number
  expire: number
  revalidate: number
  hasExplicitRevalidate: boolean | undefined
  hasExplicitExpire: boolean | undefined
  readRootParamNames: ReadonlyArray<string> | undefined
}

type ParsedPersistedResumeDataCache = {
  decompressedByteLength: number
  cacheEntries: ParsedUseCacheEntry[]
  fetchEntries: Array<[string, CachedFetchValue]>
  encryptedBoundArgsEntries: Array<[string, string]>
  size: number
}

// Bounded cache of inflated and parsed persisted Resume Data Caches keyed by
// the serialized string (plus compression flag). Avoids repeating base64
// decoding, zlib.inflateSync, and JSON.parse on every PPR resume for the same
// prerendered shell.
const MAX_PARSED_RDC_CACHE_BYTES = 32 * 1024 * 1024
const MAX_PARSED_RDC_ENTRY_BYTES = 8 * 1024 * 1024
const parsedResumeDataCache = new LRUCache<ParsedPersistedResumeDataCache>(
  MAX_PARSED_RDC_CACHE_BYTES,
  (entry, key) => entry.size + key.length
)

function instantiateRenderResumeDataCache(
  parsed: ParsedPersistedResumeDataCache
): RenderResumeDataCache {
  const cache = new Map<string, Promise<CollectedCacheResult>>()
  for (let i = 0; i < parsed.cacheEntries.length; i++) {
    const item = parsed.cacheEntries[i]
    const bytes = item.bytes
    cache.set(
      item.key,
      Promise.resolve({
        entry: {
          value: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(bytes)
              controller.close()
            },
          }),
          tags: item.tags.slice(),
          stale: item.stale,
          timestamp: item.timestamp,
          expire: item.expire,
          revalidate: item.revalidate,
        },
        hasExplicitRevalidate: item.hasExplicitRevalidate,
        hasExplicitExpire: item.hasExplicitExpire,
        readRootParamNames: item.readRootParamNames
          ? new Set(item.readRootParamNames)
          : undefined,
        dynamicNestedCacheError: undefined,
      })
    )
  }

  return {
    mutable: false,
    cache,
    fetch: new Map(parsed.fetchEntries),
    encryptedBoundArgs: new Map(parsed.encryptedBoundArgsEntries),
    decryptedBoundArgs: new Map(),
    imageResponses: new Map(),
  }
}

/**
 * Creates an immutable render resume data cache from either:
 * 1. An existing prerender cache instance
 * 2. A serialized cache string
 *
 * @param renderResumeDataCache - A RenderResumeDataCache instance to be used directly
 * @param prerenderResumeDataCache - A PrerenderResumeDataCache instance to convert to immutable
 * @param persistedCache - A serialized cache string to parse
 * @param maxPostponedStateSizeBytes - The max compressed size limit in bytes (used to calculate 5x decompression limit)
 * @param disableResumeDataCacheCompression - Whether the persisted cache is raw JSON instead of compressed
 * @returns An immutable RenderResumeDataCache instance
 */
export function createRenderResumeDataCache(
  resumeDataCache: ResumeDataCache
): RenderResumeDataCache
export function createRenderResumeDataCache(
  persistedCache: string,
  maxPostponedStateSizeBytes: number | undefined,
  disableResumeDataCacheCompression?: boolean
): RenderResumeDataCache
export function createRenderResumeDataCache(
  resumeDataCacheOrPersistedCache: ResumeDataCache | string,
  maxPostponedStateSizeBytes?: number | undefined,
  disableResumeDataCacheCompression = false
): RenderResumeDataCache {
  if (process.env.NEXT_RUNTIME === 'edge') {
    throw new InvariantError(
      '`createRenderResumeDataCache` should not be called in edge runtime.'
    )
  } else {
    if (typeof resumeDataCacheOrPersistedCache !== 'string') {
      // If the cache is already read-only, return it directly. Otherwise we
      // perform a type change by overriding the discriminator — the underlying
      // Map references are still shared, but callers should treat the result
      // as immutable.
      if (!resumeDataCacheOrPersistedCache.mutable) {
        return resumeDataCacheOrPersistedCache
      }
      return { ...resumeDataCacheOrPersistedCache, mutable: false }
    }

    if (resumeDataCacheOrPersistedCache === 'null') {
      return {
        mutable: false,
        cache: new Map(),
        fetch: new Map(),
        encryptedBoundArgs: new Map(),
        decryptedBoundArgs: new Map(),
        imageResponses: new Map(),
      }
    }

    const maxDecompressedSize = maxPostponedStateSizeBytes
      ? maxPostponedStateSizeBytes * 5
      : 500 * 1024 * 1024
    const cacheKey = `${disableResumeDataCacheCompression ? '0' : '1'}:${resumeDataCacheOrPersistedCache}`
    const cached = parsedResumeDataCache.get(cacheKey)
    if (cached !== undefined) {
      if (
        !disableResumeDataCacheCompression &&
        cached.decompressedByteLength > maxDecompressedSize
      ) {
        throw new Error(
          `Decompressed resume data cache exceeded ${maxDecompressedSize} byte limit`
        )
      }
      return instantiateRenderResumeDataCache(cached)
    }

    let serializedResumeDataCache = resumeDataCacheOrPersistedCache
    let decompressedByteLength = 0
    if (!disableResumeDataCacheCompression) {
      // This should be a compressed string. Let's decompress it using zlib.
      // As the data we already want to decompress is in memory, we use the
      // synchronous inflateSync function.
      const { inflateSync } = require('node:zlib') as typeof import('node:zlib')

      try {
        const inflated = inflateSync(
          Buffer.from(serializedResumeDataCache, 'base64'),
          {
            maxOutputLength: maxDecompressedSize,
          }
        )
        decompressedByteLength = inflated.byteLength
        serializedResumeDataCache = inflated.toString('utf-8')
      } catch (err: unknown) {
        if (
          err instanceof RangeError &&
          (err as NodeJS.ErrnoException).code === 'ERR_BUFFER_TOO_LARGE'
        ) {
          throw new Error(
            `Decompressed resume data cache exceeded ${maxDecompressedSize} byte limit`
          )
        }
        throw err
      }
    }

    const json = JSON.parse(serializedResumeDataCache) as ResumeStoreSerialized

    const cacheEntries: ParsedUseCacheEntry[] = []
    let decodedBytesSize = 0
    for (const [key, serialized] of Object.entries(
      json.store.cache as Record<string, UseCacheCacheStoreSerialized>
    )) {
      const bytes = Buffer.from(serialized.entry.value, 'base64')
      decodedBytesSize += bytes.byteLength + key.length
      cacheEntries.push({
        key,
        bytes,
        tags: serialized.entry.tags,
        stale: serialized.entry.stale,
        timestamp: serialized.entry.timestamp,
        expire: serialized.entry.expire,
        revalidate: serialized.entry.revalidate,
        hasExplicitRevalidate: serialized.hasExplicitRevalidate,
        hasExplicitExpire: serialized.hasExplicitExpire,
        readRootParamNames: serialized.readRootParamNames,
      })
    }

    const fetchEntries = Object.entries(
      json.store.fetch as Record<string, CachedFetchValue>
    )
    const encryptedBoundArgsEntries = Object.entries(
      json.store.encryptedBoundArgs
    )

    const estimatedSize =
      decodedBytesSize +
      (decompressedByteLength || serializedResumeDataCache.length)
    const parsed: ParsedPersistedResumeDataCache = {
      decompressedByteLength,
      cacheEntries,
      fetchEntries,
      encryptedBoundArgsEntries,
      size: estimatedSize,
    }

    if (estimatedSize <= MAX_PARSED_RDC_ENTRY_BYTES) {
      parsedResumeDataCache.set(cacheKey, parsed)
    }

    return instantiateRenderResumeDataCache(parsed)
  }
}
