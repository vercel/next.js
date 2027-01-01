import {
  arrayBufferToString,
  stringToUint8Array,
} from '../app-render/encryption-utils'
import type { CachedFetchValue } from '../response-cache/types'
import {
  MIN_PREFETCHABLE_STALE,
  MIN_PRERENDERABLE_EXPIRE,
} from '../use-cache/constants'
import type { CollectedCacheResult } from '../use-cache/use-cache-wrapper'

/**
 * A generic cache store type that provides a subset of Map functionality
 */
type CacheStore<T> = Pick<
  Map<string, T>,
  'entries' | 'keys' | 'size' | 'get' | 'set' | 'has' | typeof Symbol.iterator
>

/**
 * A cache store specifically for fetch cache values
 */
export type FetchCacheStore = CacheStore<CachedFetchValue>

/**
 * A cache store for encrypted bound args of inline server functions.
 */
export type EncryptedBoundArgsCacheStore = CacheStore<string>

/**
 * An in-memory-only cache store for decrypted bound args of inline server
 * functions.
 */
export type DecryptedBoundArgsCacheStore = CacheStore<string>

/**
 * An in-memory-only cache store for rendered `ImageResponse` array buffers,
 * keyed by a serialization of the `ImageResponse` constructor args. This lets
 * the prospective prerender render the image once and hand the array buffer to
 * the final prerender within microtasks, so that metadata image routes can be
 * statically prerendered under Cache Components. Never serialized into the
 * resume store.
 */
export type ImageResponseCacheStore = CacheStore<Promise<ArrayBuffer>>

/**
 * Serialized format for "use cache" entries
 */
export interface UseCacheCacheStoreSerialized {
  entry: {
    value: string
    tags: string[]
    stale: number
    timestamp: number
    expire: number
    revalidate: number
  }
  hasExplicitRevalidate: boolean | undefined
  hasExplicitExpire: boolean | undefined
  readRootParamNames: string[] | undefined
}

// These markers carry holes from the prospective prerender to the final pass.
// They are never serialized: a request resuming the shell must be able to fill
// them. Symbol.for keeps their identity across separately bundled runtime code.
export const FALLBACK_PARAMS = Symbol.for(
  'next.resume-data-cache.fallback-params'
)
export const RUNTIME_DATA = Symbol.for('next.resume-data-cache.runtime-data')
// Unlike params/searchParams, short-lived data also prevents a static shell.
export const SESSION_DATA = Symbol.for('next.resume-data-cache.session-data')

type UseCacheCacheStoreValue =
  | Promise<CollectedCacheResult>
  | typeof FALLBACK_PARAMS
  | typeof RUNTIME_DATA
  | typeof SESSION_DATA

/**
 * A cache store for "use cache" results, or markers explaining why an entry
 * could not be included in this prerender.
 */
export type UseCacheCacheStore = CacheStore<UseCacheCacheStoreValue>

export type ParsedUseCacheEntry = {
  key: string
  bytes: Uint8Array
  tags: ReadonlyArray<string>
  stale: number
  timestamp: number
  expire: number
  revalidate: number
  hasExplicitRevalidate: boolean | undefined
  hasExplicitExpire: boolean | undefined
  readRootParamNames: ReadonlyArray<string> | undefined
}

const uint8ArrayFromBase64 = (
  Uint8Array as Uint8ArrayConstructor & {
    fromBase64?: (string: string) => Uint8Array<ArrayBuffer>
  }
).fromBase64

const NON_STRICT_BASE64_RE = /[^A-Za-z0-9+/]/

function isStrictCanonicalBase64(value: string): boolean {
  const len = value.length
  if ((len & 3) !== 0) {
    return false
  }
  if (len === 0) {
    return true
  }
  let bodyEnd = len
  if (value.charCodeAt(len - 1) === 61) {
    bodyEnd = len - 1
    if (value.charCodeAt(len - 2) === 61) {
      bodyEnd = len - 2
    }
  }
  return !NON_STRICT_BASE64_RE.test(
    bodyEnd === len ? value : value.slice(0, bodyEnd)
  )
}

/**
 * Decodes serialized cache entries into reusable parsed entries backed by
 * immutable byte buffers.
 */
export function parseUseCacheCacheStoreEntries(
  entries: Iterable<[string, UseCacheCacheStoreSerialized]>
): { parsedEntries: ParsedUseCacheEntry[]; decodedBytesSize: number } {
  const parsedEntries: ParsedUseCacheEntry[] = []
  let decodedBytesSize = 0

  for (const [
    key,
    { entry, hasExplicitRevalidate, hasExplicitExpire, readRootParamNames },
  ] of entries) {
    // Use native base64 decoding to avoid JS char-by-char string copying on
    // every PPR resume while preserving strict validation matching `atob()`.
    // When decoding via Node's `Buffer.from`, copy into an exact-sized
    // standalone Uint8Array if Node allocated from its shared slab pool so
    // small cached RDC entries do not pin full pool slabs in the LRU.
    let bytes: Uint8Array
    if (uint8ArrayFromBase64 !== undefined) {
      bytes = uint8ArrayFromBase64(entry.value)
    } else if (
      process.env.NEXT_RUNTIME === 'edge' ||
      !isStrictCanonicalBase64(entry.value)
    ) {
      bytes = stringToUint8Array(atob(entry.value))
    } else {
      const decoded = Buffer.from(entry.value, 'base64')
      bytes =
        decoded.byteOffset === 0 &&
        decoded.buffer.byteLength === decoded.byteLength
          ? new Uint8Array(decoded.buffer)
          : new Uint8Array(decoded)
    }
    decodedBytesSize += bytes.byteLength + key.length
    parsedEntries.push({
      key,
      bytes,
      tags: entry.tags,
      stale: entry.stale,
      timestamp: entry.timestamp,
      expire: entry.expire,
      revalidate: entry.revalidate,
      hasExplicitRevalidate,
      hasExplicitExpire,
      readRootParamNames,
    })
  }

  return { parsedEntries, decodedBytesSize }
}

/**
 * Instantiates a fresh UseCacheCacheStore with independent ReadableStreams and
 * mutable metadata copies over parsed entries.
 */
export function instantiateUseCacheCacheStore(
  parsedEntries: ReadonlyArray<ParsedUseCacheEntry>
): UseCacheCacheStore {
  const store = new Map<string, Promise<CollectedCacheResult>>()

  for (let i = 0; i < parsedEntries.length; i++) {
    const item = parsedEntries[i]
    const bytes = item.bytes
    store.set(
      item.key,
      Promise.resolve({
        entry: {
          value: new ReadableStream<Uint8Array>({
            start(controller) {
              // Copy per instantiation so Flight binary decoders that expose
              // views into stream chunks cannot mutate bytes cached in the LRU.
              controller.enqueue(new Uint8Array(bytes))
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
        // Serialized RDC entries are non-dynamic by construction (the
        // serializer drops dynamic entries), so this is never produced from the
        // wire — the throw path that consumes it is only reachable for dynamic
        // entries, which only exist in the in-memory RDC.
        dynamicNestedCacheError: undefined,
      })
    )
  }

  return store
}

/**
 * Parses serialized cache entries into a UseCacheCacheStore
 * @param entries - The serialized entries to parse
 * @returns A new UseCacheCacheStore containing the parsed entries
 */
export function parseUseCacheCacheStore(
  entries: Iterable<[string, UseCacheCacheStoreSerialized]>
): UseCacheCacheStore {
  return instantiateUseCacheCacheStore(
    parseUseCacheCacheStoreEntries(entries).parsedEntries
  )
}

/**
 * Serializes UseCacheCacheStore entries into an array of key-value pairs
 * @param entries - The store entries to stringify
 * @returns A promise that resolves to an array of key-value pairs with serialized values
 */
export async function serializeUseCacheCacheStore(
  entries: IterableIterator<[string, UseCacheCacheStoreValue]>,
  isCacheComponentsEnabled: boolean
): Promise<Array<[string, UseCacheCacheStoreSerialized] | null>> {
  return Promise.all(
    Array.from(entries).map(([key, value]) => {
      if (
        value === FALLBACK_PARAMS ||
        value === RUNTIME_DATA ||
        value === SESSION_DATA
      ) {
        return null
      }

      return value
        .then(
          async ({
            entry,
            hasExplicitRevalidate,
            hasExplicitExpire,
            readRootParamNames,
          }) => {
            if (
              isCacheComponentsEnabled &&
              (entry.revalidate === 0 ||
                entry.expire < MIN_PRERENDERABLE_EXPIRE ||
                entry.stale < MIN_PREFETCHABLE_STALE)
            ) {
              // The entry was omitted from the prerender result, and subsequently
              // does not need to be included in the serialized RDC.
              return null
            }

            const [left, right] = entry.value.tee()
            entry.value = right

            // We want to encode the value as a string, but we aren't sure if the
            // value is a stream of UTF-8 bytes or not, so encode it as base64.
            let encodedValue: string
            if (process.env.NEXT_RUNTIME === 'edge') {
              let binaryString: string = ''
              for await (const chunk of left) {
                binaryString += arrayBufferToString(chunk)
              }
              encodedValue = btoa(binaryString)
            } else {
              const chunks: Array<Uint8Array> = []
              for await (const chunk of left) {
                chunks.push(chunk)
              }
              encodedValue = Buffer.concat(chunks).toString('base64')
            }

            return [
              key,
              {
                entry: {
                  // Encode the value as a base64 string.
                  value: encodedValue,
                  tags: entry.tags,
                  stale: entry.stale,
                  timestamp: entry.timestamp,
                  expire: entry.expire,
                  revalidate: entry.revalidate,
                },
                hasExplicitRevalidate,
                hasExplicitExpire,
                readRootParamNames: readRootParamNames
                  ? [...readRootParamNames]
                  : undefined,
              },
            ] satisfies [string, UseCacheCacheStoreSerialized]
          }
        )
        .catch(() => {
          // Any failed cache writes should be ignored as to not discard the
          // entire cache.
          return null
        })
    })
  )
}
