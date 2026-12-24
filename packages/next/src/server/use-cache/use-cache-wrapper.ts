import type { DeepReadonly } from '../../shared/lib/deep-readonly'
/* oxlint-disable import-js/no-extraneous-dependencies */
import {
  renderToReadableStream,
  decodeReply,
  decodeReplyFromAsyncIterable,
  createTemporaryReferenceSet as createServerTemporaryReferenceSet,
} from 'react-server-dom-webpack/server'
import {
  createFromReadableStream,
  encodeReply,
  createTemporaryReferenceSet as createClientTemporaryReferenceSet,
} from 'react-server-dom-webpack/client'
import { prerender } from 'react-server-dom-webpack/static'

import type { WorkStore } from '../app-render/work-async-storage.external'
import { workAsyncStorage } from '../app-render/work-async-storage.external'
import type {
  PrerenderStoreModernClient,
  PrerenderStoreModernRuntime,
  PrerenderStoreModernServer,
  PrivateUseCacheStore,
  RequestStore,
  RevalidateStore,
  UseCacheStore,
  ValidationStoreClient,
  WorkUnitStore,
} from '../app-render/work-unit-async-storage.external'
import {
  getHmrRefreshHash,
  getResumeDataCache,
  getVaryParamsAccumulator,
  workUnitAsyncStorage,
  getDraftModeProviderForCacheScope,
  getCacheSignal,
  isHmrRefresh,
  getServerComponentsHmrCache,
  willConsumerServerCache,
} from '../app-render/work-unit-async-storage.external'
import { accumulateVaryParam } from '../app-render/vary-params'

import {
  applyOwnerStack,
  makeDevtoolsIOAwarePromise,
  makeDynamicHangingPromise,
  makeFallbackParamsHangingPromise,
  makeUntrackedHangingPromise,
  makeSessionDataHangingPromise,
  makeURLDataHangingPromise,
  makePrefetchHangingPromise,
  makeUnknownRuntimeDataHangingPromise,
  RENDER_STAGES_BY_DATA_KIND,
  trackFallbackParamsAccessed,
  trackURLDataAccessed,
  trackIncompatibleShellContent,
  trackPromiseUsed,
} from '../dynamic-rendering-utils'

import type { ClientReferenceManifest } from '../../build/webpack/plugins/flight-manifest-plugin'

import {
  getClientReferenceManifest,
  getRscModuleMappingForUseCache,
  getServerActionsManifest,
  getServerModuleMap,
  normalizeWorkerPageName,
} from '../app-render/manifests-singleton'
import type { CacheEntry } from '../lib/cache-handlers/types'
import type { CacheSignal } from '../app-render/cache-signal'
import { decryptActionBoundArgs } from '../app-render/encryption'
import { InvariantError } from '../../shared/lib/invariant-error'
import {
  createReactServerErrorHandler,
  type DigestedError,
} from '../app-render/create-error-handler'
import stringHash from 'next/dist/compiled/string-hash'
import {
  MIN_PRERENDERABLE_EXPIRE,
  MIN_PREFETCHABLE_STALE,
  MIN_SHELL_STALE,
} from './constants'
import { NEXT_CACHE_ROOT_PARAM_TAG_ID } from '../../lib/constants'
import {
  getCacheHandler,
  getDevTieredCacheHandler,
  getPrivateCacheHandler,
  isBuiltInCacheHandler,
  isCustomCacheHandler,
  isMemoryCacheDisabled,
} from './handlers'
import type { CacheReadWriteHandler } from './tiered-cache-handler'
import { cloneCacheEntry } from './clone-cache-entry'
import { BufferedStream } from './buffered-stream'
import {
  cloneValidatedPlainArgsWithRefs,
  collectPlainObjectReferences,
  decodePlainCacheKeyParts,
  populateClientTemporaryReferences,
  populateServerTemporaryReferences,
  tryEncodePlainCacheKeyParts,
  type PlainEncodedCacheKey,
} from './plain-cache-key'
import {
  abortDirectCacheScope,
  ensureDirectCacheScopeDispatcher,
  encodePlainFlightRow,
  hasActiveReactTaints,
  invokeInDirectCacheScope,
  runInDirectCacheScope,
  tryClonePlainCacheValue,
  tryDecodePlainFlightBuffer,
  type ClonedPlainCacheValue,
  type DirectCacheScope,
} from './plain-cache-value'
import {
  DEFAULT_CACHE_GET_EXPIRATION_SYNC,
  DEFAULT_CACHE_GET_SYNC,
  DEFAULT_CACHE_PENDING_SET,
  DEFAULT_CACHE_SET_BUFFER,
  type DefaultCacheHandlerWithFastPath,
} from '../lib/cache-handlers/default'
import { streamFromBuffer } from '../stream-utils/node-web-streams-helper'
import { NEXT_INSTANT_TEST_COOKIE } from '../../client/components/app-router-headers'
import {
  RequestCookiesAdapter,
  type ReadonlyRequestCookies,
} from '../web/spec-extension/adapters/request-cookies'
import {
  HeadersAdapter,
  type ReadonlyHeaders,
} from '../web/spec-extension/adapters/headers'
import {
  NestedDynamicUseCacheError,
  UnexpectedCacheMissError,
  UseCacheDeadlockError,
  UseCacheTimeoutError,
} from './use-cache-errors'
import {
  createNestedCacheShortExpireError,
  createNestedCacheZeroRevalidateError,
  createUseCachePrivateInsidePublicUseCacheError,
  createUseCachePrivateInsideUnstableCacheError,
  createUseCachePrivateOutsideRequestContextError,
} from './use-cache-messages'
import {
  createHangingInputAbortSignal,
  throwToInterruptStaticGeneration,
} from '../app-render/dynamic-rendering'
import {
  makeErroringSearchParamsForUseCache,
  type SearchParams,
} from '../request/search-params'
import type { Params } from '../request/params'
import type { ResumeDataCache } from '../resume-data-cache/resume-data-cache'
import {
  FALLBACK_PARAMS,
  RUNTIME_DATA,
  SESSION_DATA,
} from '../resume-data-cache/cache-store'
import { createLazyResult, isResolvedLazyResult } from '../lib/lazy-result'
import {
  abortOnDynamicAccess,
  dynamicAccessAsyncStorage,
  type DynamicAccessAsyncStore,
} from '../app-render/dynamic-access-async-storage.external'
import type { CacheLife } from './cache-life'
import {
  RenderStage,
  type AdvanceableRenderStage,
} from '../app-render/staged-rendering'
import * as Log from '../../build/output/log'
import { getServerReact, getClientReact } from '../runtime-reacts.external'
import { createPromiseWithResolvers } from '../../shared/lib/promise-with-resolvers'

interface PrivateCacheContext {
  readonly kind: 'private'
  readonly outerWorkUnitStore:
    | RequestStore
    | PrivateUseCacheStore
    | PrerenderStoreModernRuntime
  readonly skipPropagation: boolean
  readonly outerOwnerStack: string | undefined
  /** The `'use cache'` function's server reference id (second arg of `cache()`). */
  readonly functionId: string
  /** The cache handler kind (first arg of `cache()`, e.g. 'default'). */
  readonly handlerKind: string
}

interface PublicCacheContext {
  readonly kind: 'public'
  // TODO: We should probably forbid nesting "use cache" inside unstable_cache.
  readonly outerWorkUnitStore: Exclude<
    WorkUnitStore,
    PrerenderStoreModernClient | ValidationStoreClient
  >
  readonly skipPropagation: boolean
  readonly outerOwnerStack: string | undefined
  /** The `'use cache'` function's server reference id (second arg of `cache()`). */
  readonly functionId: string
  /** The cache handler kind (first arg of `cache()`, e.g. 'default'). */
  readonly handlerKind: string
  /**
   * Eagerly captured at `cache()` entry, pointing at this invocation's call
   * site. Only set when the outer is itself a public `'use cache'` (i.e. when
   * this entry could become the propagated origin of a nested-dynamic cache
   * error in the parent). When this cache resolves dynamic, this is copied into
   * `outerWorkUnitStore.dynamicNestedCacheError` so the parent's error can use
   * it as `cause`.
   */
  readonly dynamicNestedCacheError: Error | undefined
}

type CacheContext = PrivateCacheContext | PublicCacheContext

const nextVersion = process.env.__NEXT_VERSION as string

export type CacheKeyParts = [
  id: string,
  args: unknown[],
  implementationHash: unknown,
]

interface UseCachePageInnerProps {
  params: Promise<Params>
  searchParams?: Promise<SearchParams>
}

export interface UseCachePageProps {
  params: Promise<Params>
  searchParams: Promise<SearchParams>
  $$isPage: true
}

export type UseCacheLayoutProps = {
  params: Promise<Params>
  $$isLayout: true
} & {
  // The value type should be React.ReactNode. But such an index signature would
  // be incompatible with the other two props.
  [slot: string]: any
}

/**
 * Cache entry metadata for propagation. Separated from the stream to make
 * ownership clear: metadata is freely shareable, streams must be explicitly
 * tee'd for each consumer.
 */
interface CacheResultMetadata {
  readonly tags: string[]
  readonly revalidate: number
  readonly expire: number
  readonly stale: number
  readonly timestamp: number
  readonly readRootParamNames: ReadonlySet<string> | undefined
  readonly hasExplicitRevalidate: boolean | undefined
  readonly hasExplicitExpire: boolean | undefined
  readonly dynamicNestedCacheError: Error | undefined
}

/**
 * Encapsulates a pending cache invocation for deduping. Manages lazy stream
 * tee-ing (via fork()) and metadata access for both intra-request and
 * cross-request joiners.
 */
class SharedCacheEntry {
  private stream: ReadableStream<Uint8Array> | undefined
  private readonly bufferedStream: BufferedStream | undefined

  /**
   * Resolves when collection finishes, without waiting for handler writes.
   */
  public readonly pendingMetadata: Promise<CacheResultMetadata>

  /**
   * Resolves with collected metadata after any handler writes settle. Write
   * failures do not discard the metadata. Collection failures still reject this
   * promise.
   */
  public readonly pendingCompletion: Promise<CacheResultMetadata>

  constructor(
    stream: ReadableStream<Uint8Array> | undefined,
    bufferedStream: BufferedStream | undefined,
    pendingMetadata: Promise<CacheResultMetadata>,
    pendingWrite: Promise<void> | undefined
  ) {
    this.stream = stream
    this.bufferedStream = bufferedStream
    this.pendingMetadata = pendingMetadata
    this.pendingCompletion =
      pendingWrite === undefined
        ? pendingMetadata
        : pendingWrite.then(
            () => pendingMetadata,
            () => pendingMetadata
          )
  }

  static fromStream(
    stream: ReadableStream<Uint8Array>,
    pendingMetadata: Promise<CacheResultMetadata>,
    pendingWrite: Promise<void> | undefined
  ): SharedCacheEntry {
    return new SharedCacheEntry(
      stream,
      undefined,
      pendingMetadata,
      pendingWrite
    )
  }

  static fromBufferedStream(
    bufferedStream: BufferedStream,
    pendingMetadata: Promise<CacheResultMetadata>,
    pendingWrite: Promise<void> | undefined
  ): SharedCacheEntry {
    return new SharedCacheEntry(
      undefined,
      bufferedStream,
      pendingMetadata,
      pendingWrite
    )
  }

  /**
   * Returns a stream copy for the caller. Entries backed by a `BufferedStream`
   * fan out directly from the shared chunk buffer without `ReadableStream.tee()`.
   * Entries backed by a raw `ReadableStream` fall back to teeing.
   */
  fork(): ReadableStream<Uint8Array> {
    if (this.bufferedStream !== undefined) {
      return this.bufferedStream.createStream()
    }
    const [forked, remaining] = this.stream!.tee()
    this.stream = remaining
    return forked
  }
}

export type SharedCacheResult =
  | {
      readonly type: 'cached'
      readonly entry: SharedCacheEntry
    }
  | {
      readonly type: 'prerender-dynamic'
      readonly reason:
        | typeof FALLBACK_PARAMS
        | typeof RUNTIME_DATA
        | typeof SESSION_DATA
      readonly hangingPromise: Promise<never>
    }

function ignoreReject() {}

/**
 * Manages the deferred promise for a shared cache result, tracks which maps
 * it's registered in, and drives cleanup from resolve/reject.
 *
 * Cached results stay in the maps until collection finishes and handler writes
 * settle. Later invocations can join while either remains pending. For
 * 'prerender-dynamic' and errors, cleanup is immediate.
 */
export interface PendingCacheInvocation {
  join(): Promise<SharedCacheResult>
}

class ResolvableSharedCacheResult implements PendingCacheInvocation {
  private deferred: PromiseWithResolvers<SharedCacheResult> | undefined
  private resolvedResult: SharedCacheResult | undefined
  private rejectedError: unknown
  private hasRejected = false
  private intraMap: Map<string, PendingCacheInvocation> | undefined
  private intraKey = ''
  private intraRetentionMap: Map<string, Promise<SharedCacheResult>> | undefined
  private crossMap: Map<string, PendingCacheInvocation> | undefined
  private crossKey = ''

  public get hasJoiners(): boolean {
    return this.deferred !== undefined
  }

  public join(): Promise<SharedCacheResult> {
    if (this.deferred !== undefined) {
      return this.deferred.promise
    }
    if (this.resolvedResult !== undefined) {
      return Promise.resolve(this.resolvedResult)
    }
    if (this.hasRejected) {
      return Promise.reject(this.rejectedError)
    }
    return (this.deferred = createPromiseWithResolvers<SharedCacheResult>())
      .promise
  }

  registerIntra(
    map: Map<string, PendingCacheInvocation>,
    key: string,
    retentionMap?: Map<string, Promise<SharedCacheResult>>
  ): void {
    map.set(key, this)
    this.intraMap = map
    this.intraKey = key
    this.intraRetentionMap = retentionMap
  }

  registerCross(map: Map<string, PendingCacheInvocation>, key: string): void {
    map.set(key, this)
    this.crossMap = map
    this.crossKey = key
  }

  resolve(result: SharedCacheResult): void {
    this.resolvedResult = result
    this.deferred?.resolve(result)
    if (result.type === 'cached') {
      // Retain only an entry that collected successfully. A failed collection
      // leaves metadata a later invocation cannot read, so it is dropped like
      // any other failure and the next invocation regenerates.
      result.entry.pendingCompletion.then(
        () => this.cleanupAndRetain(result),
        () => this.cleanup()
      )
    } else {
      this.cleanup()
    }
  }

  reject(error: unknown): void {
    // The promise stored in the dedup maps has no consumer unless a concurrent
    // invocation joined it, so we attach a noop catch handler to prevent the
    // rejection from being reported as unhandled. The leader rethrows the
    // error into the render, which is where it's surfaced.
    this.hasRejected = true
    this.rejectedError = error
    if (this.deferred !== undefined) {
      this.deferred.promise.catch(ignoreReject)
      this.deferred.reject(error)
    }
    this.cleanup()
  }

  /**
   * Drops the pending registrations, leaving nothing for a later invocation to
   * join. Used when the invocation produced no entry that a later one could
   * serve: an error has no value, and a 'prerender-dynamic' result is a hanging
   * promise bound to the leader's render signal.
   */
  public cleanup(): void {
    if (this.intraMap !== undefined) {
      this.intraMap.delete(this.intraKey)
    }
    if (this.crossMap !== undefined) {
      this.crossMap.delete(this.crossKey)
    }
  }

  /**
   * Drops the pending registrations and moves the entry into the retention map
   * where one was given, so a later invocation in the same request can reuse it
   * instead of repeating the lookup and, on a miss, the work.
   */
  private cleanupAndRetain(result: SharedCacheResult): void {
    if (this.intraMap !== undefined) {
      this.intraMap.delete(this.intraKey)
      if (this.intraRetentionMap !== undefined) {
        this.intraRetentionMap.set(
          this.intraKey,
          this.deferred?.promise ?? Promise.resolve(result)
        )
      }
    }
    if (this.crossMap !== undefined) {
      this.crossMap.delete(this.crossKey)
    }
  }
}

/**
 * Module-scope map for cross-request deduplication. Keyed by `cacheHandlerKey`
 * (specific key on warm path, coarse key on cold path). Entries live only for
 * the duration of the leader's invocation.
 */
const crossRequestPendingCacheInvocations = new Map<
  string,
  PendingCacheInvocation
>()

// Prevent duplicate background revalidations for the same key until generation
// and cache writes finish.
const backgroundRevalidations = new Map<string, Promise<void>>()

// The first argument at each call site is the full directive that produced
// the invocation, e.g. "'use cache'" or "'use cache: remote'".
const debug = process.env.NEXT_PRIVATE_DEBUG_CACHE
  ? console.debug.bind(console)
  : undefined

const filterStackFrame =
  process.env.NODE_ENV !== 'production'
    ? (require('../lib/source-maps') as typeof import('../lib/source-maps'))
        .filterStackFrameDEV
    : undefined
const findSourceMapURL =
  process.env.NODE_ENV !== 'production'
    ? (require('../lib/source-maps') as typeof import('../lib/source-maps'))
        .findSourceMapURLDEV
    : undefined

// Tracks which root params each cache function has historically read. Used to
// compute the specific cache key upfront on subsequent invocations. In-memory
// only — after server restart, the coarse-key redirect entry in the cache
// handler provides fallback.
const knownRootParamsByFunctionId = new Map<string, Set<string>>()

function addKnownRootParamNames(
  id: string,
  names: ReadonlySet<string>
): Set<string> {
  const existing = knownRootParamsByFunctionId.get(id)
  if (existing) {
    for (const name of names) {
      existing.add(name)
    }
    return existing
  }
  const created = new Set(names)
  knownRootParamsByFunctionId.set(id, created)
  return created
}

function computeRootParamsCacheKeySuffix(
  rootParams: Params,
  paramNames: ReadonlySet<string>
): string {
  if (paramNames.size === 0) {
    return ''
  }

  return JSON.stringify(
    [...paramNames]
      .sort()
      .map((paramName) => [paramName, rootParams[paramName]])
  )
}

function createRootParamsUnavailableError(
  route: string,
  rootParamNames: ReadonlySet<string>
): Error {
  const paramNames = [...rootParamNames].sort().join(', ')
  return new Error(
    `Route ${route} used root params (${paramNames}) inside \`"use cache"\` nested within \`unstable_cache\`. Root params are not available in this context.`
  )
}

// Next-internal cookies that must not vary the private cache key, since they're
// not part of the application's own cookie state. The instant-navigation cookie
// toggles while a navigation lock is held, so including it would force spurious
// misses.
const COOKIES_EXCLUDED_FROM_PRIVATE_CACHE_KEY = new Set<string>([
  NEXT_INSTANT_TEST_COOKIE,
])

// Request and transport headers that must not vary the private cache key. They
// either differ between otherwise-equivalent requests, which would cause
// spurious misses (a browser reload adds `cache-control`/`pragma` that an
// initial navigation doesn't, and `accept`/`sec-fetch-*` differ between an HTML
// navigation and an RSC or prefetch request for the same page), or are
// connection- and proxy-level rather than application data. The `cookie` header
// is excluded because cookies are keyed separately below (via the dedicated
// cookie path, which applies `COOKIES_EXCLUDED_FROM_PRIVATE_CACHE_KEY`);
// including the raw header would duplicate them and reintroduce the cookies
// that path excludes. Header names are lowercased by `HeadersAdapter`, so every
// entry here is lowercase.
const HEADERS_EXCLUDED_FROM_PRIVATE_CACHE_KEY = new Set<string>([
  'accept',
  'accept-encoding',
  'cache-control',
  'connection',
  'cookie',
  'if-match',
  'if-modified-since',
  'if-none-match',
  'if-range',
  'if-unmodified-since',
  'keep-alive',
  'pragma',
  'priority',
  'purpose',
  'range',
  'sec-fetch-dest',
  'sec-fetch-mode',
  'sec-fetch-site',
  'sec-fetch-user',
  'sec-purpose',
  'te',
  'upgrade',
  'upgrade-insecure-requests',
  'x-forwarded-for',
  'x-forwarded-host',
  'x-forwarded-port',
  'x-forwarded-proto',
])

// TODO: This varies the dev private cache key by the request's cookies and
// headers (minus the transport and content-negotiation headers excluded above).
// It's a heuristic: it still over-keys (a cache that reads only one cookie or
// header varies by all of them) and the header denylist is necessarily
// incomplete. Follow up by tracking which cookies and headers a cache function
// actually reads (the same mechanism root params use via `readRootParamNames`)
// and keying by only those. Note that Next-internal flight headers such as
// `rsc` and `next-router-state-tree` are already stripped upstream in
// `getHeaders`, so they never appear here.
function computePrivateCacheKeyRequestSuffix(
  cookies: ReadonlyRequestCookies,
  headers: ReadonlyHeaders
): string {
  const relevantCookies = cookies
    .getAll()
    .filter(
      (cookie) => !COOKIES_EXCLUDED_FROM_PRIVATE_CACHE_KEY.has(cookie.name)
    )
    .map((cookie): [string, string] => [cookie.name, cookie.value])
    .sort(([nameA], [nameB]) => (nameA < nameB ? -1 : nameA > nameB ? 1 : 0))

  const relevantHeaders = [...headers.entries()]
    .filter(([name]) => !HEADERS_EXCLUDED_FROM_PRIVATE_CACHE_KEY.has(name))
    .sort(([nameA], [nameB]) => (nameA < nameB ? -1 : nameA > nameB ? 1 : 0))

  if (relevantCookies.length === 0 && relevantHeaders.length === 0) {
    return ''
  }

  return JSON.stringify({ cookies: relevantCookies, headers: relevantHeaders })
}

function saveToResumeDataCache(
  resumeDataCache: ResumeDataCache | null,
  serializedCacheKey: string,
  pendingCacheResult: Promise<CollectedCacheResult>,
  logPrefix: string
): Promise<CollectedCacheResult> {
  if (!resumeDataCache?.mutable) {
    return pendingCacheResult
  }

  const split = clonePendingCacheResult(pendingCacheResult)
  const savedCacheResult = getNthCacheResult(split, 0)
  const rdcResult = getNthCacheResult(split, 1)

  // The RDC is per-page and root params are fixed within a page, so we always
  // use the coarse key (without root param suffix). Unlike the cache handler,
  // the RDC doesn't need root-param-specific keys for isolation.
  resumeDataCache.cache.set(serializedCacheKey, rdcResult)
  debug?.(logPrefix, 'Resume Data Cache entry saved', serializedCacheKey)

  return savedCacheResult
}

/**
 * A joiner's RDC context may differ from the leader's:
 *
 * - Intra-request: the leader was nested inside another cache (no accessible
 *   RDC) while this joiner is top-level and has one.
 * - Cross-request: the leader belongs to a different request entirely — this
 *   request's RDC has never seen the entry.
 *
 * In both cases the joiner must save to its own RDC so its final prerender can
 * resume from the entry. Constructs a `CollectedCacheResult` from a forked
 * stream branch of the shared entry and the awaited metadata.
 *
 * An existing entry avoids redundant saves when the intra-request leader
 * already saved to the same RDC. A marker, however, can be replaced by a
 * successful fill.
 */
function saveSharedCacheEntryToResumeDataCache(
  serializedCacheKey: string,
  sharedCacheEntry: SharedCacheEntry,
  resumeDataCache: ResumeDataCache | null,
  logPrefix: string
): void {
  if (!resumeDataCache?.mutable) {
    return
  }

  const existingEntry = resumeDataCache.cache.get(serializedCacheKey)
  if (
    existingEntry !== undefined &&
    existingEntry !== FALLBACK_PARAMS &&
    existingEntry !== RUNTIME_DATA &&
    existingEntry !== SESSION_DATA
  ) {
    return
  }

  const rdcResult: Promise<CollectedCacheResult> =
    sharedCacheEntry.pendingMetadata.then((metadata) => ({
      entry: {
        value: sharedCacheEntry.fork(),
        tags: metadata.tags,
        revalidate: metadata.revalidate,
        expire: metadata.expire,
        stale: metadata.stale,
        timestamp: metadata.timestamp,
      },
      readRootParamNames: metadata.readRootParamNames,
      hasExplicitRevalidate: metadata.hasExplicitRevalidate,
      hasExplicitExpire: metadata.hasExplicitExpire,
      dynamicNestedCacheError: metadata.dynamicNestedCacheError,
    }))

  resumeDataCache.cache.set(serializedCacheKey, rdcResult)
  debug?.(
    logPrefix,
    'Resume Data Cache entry saved by joiner',
    serializedCacheKey
  )
}

/**
 * Registers pending nested metadata with the outer cache store. The supplied
 * promise must fulfill only after metadata propagation completes. Callers must
 * register the promise before returning the nested value.
 */
function trackNestedCacheMetadata(
  cacheContext: CacheContext,
  pendingMetadata: Promise<unknown>
): void {
  const { outerWorkUnitStore } = cacheContext
  if (
    cacheContext.skipPropagation ||
    (outerWorkUnitStore.type !== 'cache' &&
      outerWorkUnitStore.type !== 'private-cache')
  ) {
    return
  }

  const pendingSet = outerWorkUnitStore.pendingNestedCacheMetadata
  const tracked = pendingMetadata.finally(() => {
    pendingSet.delete(tracked)
  })
  // This handler prevents an unhandled rejection if the promise rejects before
  // `collectResult` waits for it.
  tracked.catch(ignoreReject)
  pendingSet.add(tracked)
}

/**
 * Completes a join onto another invocation's entry, whether that invocation is
 * still filling or has already finished: forks the stream, saves to this
 * invocation's RDC if the leader had none, and balances the cache signal read
 * once the entry is fully collected.
 */
function serveJoinedCacheEntry(
  sharedCacheEntry: SharedCacheEntry,
  serializedCacheKey: string,
  resumeDataCache: ResumeDataCache | null,
  cacheContext: CacheContext,
  cacheSignal: CacheSignal | null,
  logPrefix: string
): ReadableStream<Uint8Array> {
  const stream = sharedCacheEntry.fork()

  // If the leader was nested inside another cache (no accessible RDC), it
  // couldn't save to the RDC. This joiner may be top-level with an RDC, in
  // which case it must save here; otherwise the RDC lookup during the final
  // prerender will miss.
  saveSharedCacheEntryToResumeDataCache(
    serializedCacheKey,
    sharedCacheEntry,
    resumeDataCache,
    logPrefix
  )

  // End the cache read after collection and metadata propagation, not when the
  // value stream becomes available. This does not wait for handler persistence.
  // A failed collection or propagation must still end the read so it cannot
  // stall prerendering. The catch prevents an unhandled rejection after the
  // stream has been returned.
  const pendingPropagation = sharedCacheEntry.pendingMetadata.then(
    (metadata) => {
      maybePropagateCacheEntryMetadata(cacheContext, metadata)
    }
  )
  trackNestedCacheMetadata(cacheContext, pendingPropagation)
  pendingPropagation
    .finally(() => {
      cacheSignal?.endRead()
    })
    .catch(ignoreReject)

  return stream
}

function saveToCacheHandler(
  cacheHandler: CacheReadWriteHandler,
  id: string,
  cacheHandlerKeyBase: string,
  savedCacheResult: Promise<CollectedCacheResult>,
  rootParams: Params | undefined
): Promise<void> {
  // Write the entry to the cache handler. With root params, this is a redirect
  // entry at the coarse key plus the actual entry at the specific key;
  // otherwise just the entry at the coarse key. Both set calls are fired
  // together and awaited in parallel.
  return savedCacheResult.then(async (collectedResult) => {
    const { entry: fullEntry, readRootParamNames } = collectedResult

    // Use the combined set (union of all historically observed reads) for both
    // the specific key and the redirect entry's tags. The read path computes
    // cacheHandlerKey from this same union (knownRootParamsByFunctionId), so
    // the write path must use the identical set to land on the same specific
    // key. If we used only the current invocation's reads, a function that
    // conditionally reads different root params across invocations would
    // scatter entries across different specific keys, making previous entries
    // unreachable from the read path's union-based lookup.
    const rootParamNames = readRootParamNames
      ? addKnownRootParamNames(id, readRootParamNames)
      : knownRootParamsByFunctionId.get(id)

    const setPromises: Promise<void>[] = []
    let coarseEntry: CacheEntry = fullEntry

    if (rootParamNames && rootParamNames.size > 0 && rootParams) {
      const specificKey =
        cacheHandlerKeyBase +
        computeRootParamsCacheKeySuffix(rootParams, rootParamNames)

      setPromises.push(
        // Capture synchronous `set()` throws as rejected write promises.
        new Promise<void>((resolve) => {
          resolve(cacheHandler.set(specificKey, Promise.resolve(fullEntry)))
        })
      )

      // The coarse key gets a redirect entry instead. On a cold server (empty
      // knownRootParamsByFunctionId), its tags tell a reader which root params
      // to include in the specific-key lookup.
      const rootParamTags = [...rootParamNames].map(
        (paramName) => NEXT_CACHE_ROOT_PARAM_TAG_ID + paramName
      )

      coarseEntry = {
        value: new ReadableStream({
          start(controller) {
            // Single byte so the entry has non-zero size in LRU caches.
            controller.enqueue(new Uint8Array([0]))
            controller.close()
          },
        }),
        tags: [...fullEntry.tags, ...rootParamTags],
        stale: fullEntry.stale,
        timestamp: fullEntry.timestamp,
        expire: fullEntry.expire,
        revalidate: fullEntry.revalidate,
      } satisfies CacheEntry
    }

    setPromises.push(
      // Capture synchronous `set()` throws as rejected write promises.
      new Promise<void>((resolve) => {
        resolve(
          cacheHandler.set(cacheHandlerKeyBase, Promise.resolve(coarseEntry))
        )
      })
    )

    // A failed write must not finish the operation while another write is
    // pending.
    for (const result of await Promise.allSettled(setPromises)) {
      if (result.status === 'rejected') {
        throw result.reason
      }
    }
  })
}

type PreClonedPlainArgs = {
  readonly args: unknown[]
  readonly objectRefs: Map<object, string> | undefined
  readonly implementationPart: CacheKeyParts[2]
}

function generateCacheEntry(
  workStore: WorkStore,
  cacheContext: CacheContext,
  clientReferenceManifest: DeepReadonly<ClientReferenceManifest>,
  encodedArguments: FormData | string,
  plainCacheKey: PlainEncodedCacheKey | null,
  fn: (...args: unknown[]) => Promise<unknown>,
  timeoutError: UseCacheTimeoutError | undefined,
  deadlockError: UseCacheDeadlockError | undefined,
  allowDirectPlainValue = false,
  preClonedPlainArgs?: PreClonedPlainArgs
) {
  // We need to run this inside a clean AsyncLocalStorage snapshot so that the cache
  // generation cannot read anything from the context we're currently executing which
  // might include request specific things like cookies() inside a React.cache().
  // Note: It is important that we await at least once before this because it lets us
  // pop out of any stack specific contexts as well - aka "Sync" Local Storage.
  return workStore.runInCleanSnapshot(
    generateCacheEntryWithRestoredWorkStore,
    workStore,
    cacheContext,
    clientReferenceManifest,
    encodedArguments,
    plainCacheKey,
    fn,
    timeoutError,
    deadlockError,
    allowDirectPlainValue,
    preClonedPlainArgs
  )
}

function generateCacheEntryWithRestoredWorkStore(
  workStore: WorkStore,
  cacheContext: CacheContext,
  clientReferenceManifest: DeepReadonly<ClientReferenceManifest>,
  encodedArguments: FormData | string,
  plainCacheKey: PlainEncodedCacheKey | null,
  fn: (...args: unknown[]) => Promise<unknown>,
  timeoutError: UseCacheTimeoutError | undefined,
  deadlockError: UseCacheDeadlockError | undefined,
  allowDirectPlainValue: boolean,
  preClonedPlainArgs: PreClonedPlainArgs | undefined
) {
  // Since we cleared the AsyncLocalStorage we need to restore the workStore.
  // Note: We explicitly don't restore the RequestStore nor the PrerenderStore.
  // We don't want any request specific information leaking an we don't want to create a
  // bloated fake request mock for every cache call. So any feature that currently lives
  // in RequestStore but should be available to Caches need to move to WorkStore.
  // PrerenderStore is not needed inside the cache scope because the outer most one will
  // be the one to report its result to the outer Prerender.
  return workAsyncStorage.run(
    workStore,
    generateCacheEntryWithCacheContext,
    workStore,
    cacheContext,
    clientReferenceManifest,
    encodedArguments,
    plainCacheKey,
    fn,
    timeoutError,
    deadlockError,
    allowDirectPlainValue,
    preClonedPlainArgs
  )
}

function createUseCacheStore(
  workStore: WorkStore,
  cacheContext: CacheContext,
  defaultCacheLife: Required<CacheLife>
): UseCacheStore {
  if (cacheContext.kind === 'private') {
    const outerWorkUnitStore = cacheContext.outerWorkUnitStore

    return {
      type: 'private-cache',
      phase: 'render',
      consumerWillServerCache: true,
      implicitTags: outerWorkUnitStore?.implicitTags,
      revalidate: defaultCacheLife.revalidate,
      expire: defaultCacheLife.expire,
      stale: defaultCacheLife.stale,
      explicitRevalidate: undefined,
      explicitExpire: undefined,
      explicitStale: undefined,
      tags: null,
      hmrRefreshHash: getHmrRefreshHash(outerWorkUnitStore),
      isHmrRefresh: isHmrRefresh(outerWorkUnitStore),
      serverComponentsHmrCache: getServerComponentsHmrCache(outerWorkUnitStore),
      forceRevalidate: shouldForceRevalidate(workStore, outerWorkUnitStore),
      draftMode: getDraftModeProviderForCacheScope(
        workStore,
        outerWorkUnitStore
      ),
      rootParams: outerWorkUnitStore.rootParams,
      readRootParamNames: new Set<string>(),
      pendingNestedCacheMetadata: new Set<Promise<unknown>>(),
      // Every private cache scope is its own work unit. Any cache keyed on
      // headers() or cookies() needs to be invalidated. Otherwise some
      // Next.js API semantics leak across render passes.
      headers: HeadersAdapter.fresh(outerWorkUnitStore.headers),
      cookies: RequestCookiesAdapter.fresh(outerWorkUnitStore.cookies),
      outerOwnerStack: cacheContext.outerOwnerStack,
    }
  } else {
    let useCacheOrRequestStore: RequestStore | UseCacheStore | undefined
    const outerWorkUnitStore = cacheContext.outerWorkUnitStore

    switch (outerWorkUnitStore.type) {
      case 'cache':
      case 'private-cache':
      case 'request':
        useCacheOrRequestStore = outerWorkUnitStore
        break
      case 'prerender-runtime':
      case 'prerender':
      case 'prerender-legacy':
      case 'unstable-cache':
      case 'build-time-generator':
        break
      default:
        outerWorkUnitStore satisfies never
    }

    let fallbackRootParamsPrerender: PrerenderStoreModernServer | null = null
    if (outerWorkUnitStore.type === 'cache') {
      fallbackRootParamsPrerender =
        outerWorkUnitStore.fallbackRootParamsPrerender
    } else if (outerWorkUnitStore.type === 'prerender') {
      const { fallbackRouteParams } = outerWorkUnitStore
      if (
        fallbackRouteParams !== null &&
        Object.keys(outerWorkUnitStore.rootParams).some((name) =>
          fallbackRouteParams.has(name)
        )
      ) {
        fallbackRootParamsPrerender = outerWorkUnitStore
      }
    }

    return {
      type: 'cache',
      phase: 'render',
      fallbackRootParamsPrerender,
      consumerWillServerCache: true,
      implicitTags: outerWorkUnitStore.implicitTags,
      revalidate: defaultCacheLife.revalidate,
      expire: defaultCacheLife.expire,
      stale: defaultCacheLife.stale,
      explicitRevalidate: undefined,
      explicitExpire: undefined,
      explicitStale: undefined,
      tags: null,
      hmrRefreshHash: getHmrRefreshHash(outerWorkUnitStore),
      isHmrRefresh: useCacheOrRequestStore?.isHmrRefresh ?? false,
      serverComponentsHmrCache:
        useCacheOrRequestStore?.serverComponentsHmrCache,
      forceRevalidate: shouldForceRevalidate(workStore, outerWorkUnitStore),
      draftMode: getDraftModeProviderForCacheScope(
        workStore,
        outerWorkUnitStore
      ),
      rootParams: outerWorkUnitStore.rootParams,
      readRootParamNames: new Set<string>(),
      pendingNestedCacheMetadata: new Set<Promise<unknown>>(),
      outerOwnerStack: cacheContext.outerOwnerStack,
      dynamicNestedCacheError: undefined,
    }
  }
}

/**
 * Captures the owner stack from the outer component tree before entering a
 * cache boundary. When nested inside another cache scope, the parent's
 * outerOwnerStack is concatenated so that the full component tree is preserved
 * across multiple cache boundaries.
 */
function captureOuterOwnerStack(
  workUnitStore: WorkUnitStore
): string | undefined {
  const capturedOwnerStack =
    (getClientReact()?.captureOwnerStack?.() ??
      getServerReact()?.captureOwnerStack?.()) ||
    ''

  let parentOuterOwnerStack: string | undefined
  switch (workUnitStore.type) {
    case 'cache':
    case 'private-cache':
      parentOuterOwnerStack = workUnitStore.outerOwnerStack
      break
    case 'unstable-cache':
    case 'request':
    case 'prerender':
    case 'prerender-legacy':
    case 'prerender-runtime':
    case 'prerender-client':
    case 'validation-client':
    case 'build-time-generator':
      break
    default:
      workUnitStore satisfies never
  }

  return capturedOwnerStack + (parentOuterOwnerStack || '') || undefined
}

// The maximum time we allow a `'use cache'` entry to fill. After this, we
// assume the fill is stalled — either on hanging input to the cached function,
// or on hanging I/O inside of it — and de-opt with an error.
//
// For prerender, the effective value is clamped to 90% of the configured
// `staticPageGenerationTimeout` so the cache-fill error surfaces before the
// build worker kills the page. In dev (`request`), the configured
// `experimental.useCacheTimeout` is used straight.
function getUseCacheFillTimeoutMs(
  workStore: WorkStore,
  workUnitStoreType: 'prerender' | 'prerender-runtime' | 'request'
): number {
  const { useCacheTimeout, staticPageGenerationTimeout } = workStore

  const effectiveTimeout =
    workUnitStoreType === 'request'
      ? useCacheTimeout
      : Math.min(useCacheTimeout, staticPageGenerationTimeout * 0.9)

  return effectiveTimeout * 1000
}

// Tracks function IDs that have returned non-plain values (JSX, Promises,
// Date/Map/Set, typed arrays, `$T` argument references, etc.) so subsequent
// calls go straight to React Flight without speculative direct execution.
const nonPlainCacheFunctionIds = new Set<string>()
const MAX_NON_PLAIN_CACHE_FUNCTION_IDS = 4096

// Cached single-element `[buildId]` tuples for `computeCacheKeyImplementationPart`
// in production so we don't allocate a fresh array on every `"use cache"` call.
let cachedBuildIdKey: string | undefined
let cachedBuildIdTuple: [string] | undefined

function createLazyBufferCacheEntry(
  metadata: Omit<CacheEntry, 'value'>,
  getBuffer: () => Buffer
): CacheEntry {
  let materializedStream: ReadableStream<Uint8Array> | undefined
  return {
    get value() {
      return (materializedStream ??= streamFromBuffer(getBuffer()))
    },
    set value(next: ReadableStream<Uint8Array>) {
      materializedStream = next
    },
    timestamp: metadata.timestamp,
    revalidate: metadata.revalidate,
    expire: metadata.expire,
    stale: metadata.stale,
    tags: metadata.tags,
  }
}

function generateCacheEntryWithCacheContext(
  workStore: WorkStore,
  cacheContext: CacheContext,
  clientReferenceManifest: DeepReadonly<ClientReferenceManifest>,
  encodedArguments: FormData | string,
  plainCacheKey: PlainEncodedCacheKey | null,
  fn: (...args: unknown[]) => Promise<unknown>,
  timeoutError: UseCacheTimeoutError | undefined,
  deadlockError: UseCacheDeadlockError | undefined,
  allowDirectPlainValue: boolean,
  preClonedPlainArgs: PreClonedPlainArgs | undefined
) {
  const defaultCacheLife = workStore.cacheLifeProfiles.default

  // Initialize the Store for this Cache entry.
  const cacheStore = createUseCacheStore(
    workStore,
    cacheContext,
    defaultCacheLife
  )

  const outerType = cacheContext.outerWorkUnitStore.type
  const needsDynamicAccessStorage =
    outerType === 'prerender' ||
    outerType === 'prerender-runtime' ||
    (outerType === 'cache' &&
      cacheContext.outerWorkUnitStore.fallbackRootParamsPrerender !== null)

  if (!needsDynamicAccessStorage) {
    return workUnitAsyncStorage.run(
      cacheStore,
      generateCacheEntryImpl,
      workStore,
      cacheContext,
      cacheStore,
      clientReferenceManifest,
      encodedArguments,
      plainCacheKey,
      fn,
      timeoutError,
      deadlockError,
      allowDirectPlainValue,
      preClonedPlainArgs
    )
  }

  return workUnitAsyncStorage.run(cacheStore, () =>
    dynamicAccessAsyncStorage.run(
      { abortController: new AbortController(), reason: null },
      generateCacheEntryImpl,
      workStore,
      cacheContext,
      cacheStore,
      clientReferenceManifest,
      encodedArguments,
      plainCacheKey,
      fn,
      timeoutError,
      deadlockError,
      allowDirectPlainValue,
      preClonedPlainArgs
    )
  )
}

function propagateCacheLifeAndTagsToRevalidateStore(
  revalidateStore: RevalidateStore,
  metadata: CacheResultMetadata
): void {
  const outerTags = (revalidateStore.tags ??= [])

  for (const tag of metadata.tags) {
    if (!outerTags.includes(tag)) {
      outerTags.push(tag)
    }
  }

  if (revalidateStore.stale > metadata.stale) {
    revalidateStore.stale = metadata.stale
  }

  if (revalidateStore.revalidate > metadata.revalidate) {
    revalidateStore.revalidate = metadata.revalidate
  }

  if (revalidateStore.expire > metadata.expire) {
    revalidateStore.expire = metadata.expire
  }
}

function propagateCacheStaleTimeToRequestStore(
  requestStore: RequestStore,
  metadata: CacheResultMetadata
): void {
  if (requestStore.stale !== undefined && requestStore.stale > metadata.stale) {
    requestStore.stale = metadata.stale
  }
}

function propagateCacheEntryMetadata(
  cacheContext: CacheContext,
  metadata: CacheResultMetadata
): void {
  if (cacheContext.kind === 'private') {
    switch (cacheContext.outerWorkUnitStore.type) {
      case 'private-cache':
        if (metadata.readRootParamNames) {
          for (const paramName of metadata.readRootParamNames) {
            cacheContext.outerWorkUnitStore.readRootParamNames.add(paramName)
          }
        }
      // fallthrough
      case 'prerender-runtime':
        propagateCacheLifeAndTagsToRevalidateStore(
          cacheContext.outerWorkUnitStore,
          metadata
        )
        break
      case 'request':
        propagateCacheStaleTimeToRequestStore(
          cacheContext.outerWorkUnitStore,
          metadata
        )
        break
      case undefined:
        break
      default:
        cacheContext.outerWorkUnitStore satisfies never
    }
  } else {
    switch (cacheContext.outerWorkUnitStore.type) {
      case 'cache':
        // If this entry's cache life is dynamic, record this invocation as the
        // origin to use as `cause` when the outer cache surfaces the
        // nested-dynamic cache error. `??=` keeps the first occurrence so the
        // cause points at the immediate dynamic child.
        if (
          cacheContext.dynamicNestedCacheError !== undefined &&
          (metadata.revalidate === 0 ||
            metadata.expire < MIN_PRERENDERABLE_EXPIRE)
        ) {
          cacheContext.outerWorkUnitStore.dynamicNestedCacheError ??=
            cacheContext.dynamicNestedCacheError
        }
      // fallthrough
      case 'private-cache':
        if (metadata.readRootParamNames) {
          for (const paramName of metadata.readRootParamNames) {
            cacheContext.outerWorkUnitStore.readRootParamNames.add(paramName)
          }
        }
      // fallthrough
      case 'prerender':
      case 'prerender-runtime':
      case 'prerender-legacy':
        propagateCacheLifeAndTagsToRevalidateStore(
          cacheContext.outerWorkUnitStore,
          metadata
        )
        break
      case 'request':
        propagateCacheStaleTimeToRequestStore(
          cacheContext.outerWorkUnitStore,
          metadata
        )
        break
      case 'unstable-cache':
      case 'build-time-generator':
        break
      default:
        cacheContext.outerWorkUnitStore satisfies never
    }
  }

  if (metadata.readRootParamNames) {
    const varyParamsAccumulator = getVaryParamsAccumulator(
      cacheContext.outerWorkUnitStore
    )
    if (varyParamsAccumulator) {
      for (const paramName of metadata.readRootParamNames) {
        accumulateVaryParam(varyParamsAccumulator.rootParams, paramName)
      }
    }
  }
}

/**
 * Conditionally propagates cache life, tags, and root param names to the outer
 * context. During prerenders (`prerender` / `prerender-runtime`) and dev
 * cache-filling requests, propagation is deferred because the entry might be
 * omitted from the final prerender due to short expire/stale times. If omitted,
 * it should not affect the prerender. The final decision happens when the entry
 * is read from the resume data cache in the final render phase — at that point
 * `propagateCacheEntryMetadata` is called unconditionally (after the omission
 * checks have already filtered out short-lived entries).
 *
 * Nested caches propagate root param names into the enclosing cache's
 * `readRootParamNames` set. This propagation is never deferred. Prerender
 * contexts also register known root param names when they read the resume
 * data cache. A response accumulator records the consumed entry's root vary
 * params to prevent segment reuse across different values.
 */
function maybePropagateCacheEntryMetadata(
  cacheContext: CacheContext,
  metadata: CacheResultMetadata
): void {
  const outerWorkUnitStore = cacheContext.outerWorkUnitStore

  switch (outerWorkUnitStore.type) {
    case 'prerender':
    case 'prerender-runtime': {
      // Don't propagate yet — the entry might be omitted from the final
      // prerender due to short expire/stale times. Propagation will happen when
      // the entry is read from the resume data cache.
      break
    }
    case 'request': {
      if (
        isValidationRender(outerWorkUnitStore) &&
        outerWorkUnitStore.cacheSignal
      ) {
        // If we're filling caches for a dev request, apply the same logic as
        // prerenders do above.
        break
      }
      // fallthrough
    }
    case 'private-cache':
    case 'cache':
    case 'unstable-cache':
    case 'prerender-legacy': {
      propagateCacheEntryMetadata(cacheContext, metadata)
      break
    }
    case 'build-time-generator':
      break
    default: {
      outerWorkUnitStore satisfies never
    }
  }
}

export interface CollectedCacheResult {
  entry: CacheEntry
  /**
   * Whether the revalidate value was explicitly set via `cacheLife()`.
   * - `true`: explicitly set
   * - `false`: implicit (propagated from a nested cache or implicitly using the
   *   default profile)
   * - `undefined`: unknown (e.g. pre-existing entry from a cache handler)
   */
  hasExplicitRevalidate: boolean | undefined
  /**
   * Whether the expire value was explicitly set via `cacheLife()`.
   * - `true`: explicitly set
   * - `false`: implicit (propagated from a nested cache or implicitly using the
   *   default profile)
   * - `undefined`: unknown (e.g. pre-existing entry from a cache handler)
   */
  hasExplicitExpire: boolean | undefined
  /**
   * The root param names that were read during cache entry generation.
   * Used to compute the specific cache key after generation completes.
   * `undefined` for pre-existing entries from cache handlers where we
   * don't have this information.
   */
  readRootParamNames: ReadonlySet<string> | undefined
  /**
   * The `Error` carried up from the first nested public `'use cache'`
   * invocation that propagated a dynamic cache life into this entry, captured
   * eagerly at that inner invocation's `cache()` entry. Used as `cause` for the
   * nested-dynamic cache error so the redbox can point at the inner invocation
   * site, not just the outer one. Lives in-memory only — intentionally dropped
   * from the serialized RDC because dynamic entries aren't serialized either.
   */
  dynamicNestedCacheError: Error | undefined
}

async function collectResult(
  savedStream: ReadableStream<Uint8Array>,
  bufferedStream: BufferedStream,
  workStore: WorkStore,
  cacheContext: CacheContext,
  innerCacheStore: UseCacheStore,
  startTime: number,
  errors: Array<unknown> // This is a live array that gets pushed into.
): Promise<CollectedCacheResult> {
  // We create a buffered stream that collects all chunks until the end to
  // ensure that RSC has finished rendering and therefore we have collected
  // all tags. In the future the RSC API might allow for the equivalent of
  // the allReady Promise that exists on SSR streams.
  //
  // If something errored or rejected anywhere in the render, we close
  // the stream as errored. This lets a CacheHandler choose to save the
  // partial result up until that point for future hits for a while to avoid
  // unnecessary retries or not to retry. We use the end of the stream for
  // this to avoid another complicated side-channel. A receiver has to consider
  // that the stream might also error for other reasons anyway such as losing
  // connection.

  const buffer = bufferedStream.chunks
  const reader = savedStream.getReader()
  let readErrored = false

  try {
    for (let entry; !(entry = await reader.read()).done;) {
      bufferedStream.push(entry.value)
    }
  } catch (error) {
    readErrored = true
    errors.push(error)
    bufferedStream.fail(error)
  }

  if (!readErrored) {
    bufferedStream.close()
  }

  // Wait for nested metadata before collecting this entry's metadata. React
  // Flight can resolve a nested root model while its referenced promises remain
  // pending. The outer function can omit those promises from its result. Its
  // stream can then finish before the nested metadata propagates. The loop
  // includes promises registered while it waits.
  while (innerCacheStore.pendingNestedCacheMetadata.size > 0) {
    await Promise.allSettled(innerCacheStore.pendingNestedCacheMetadata)
  }

  let idx = 0
  const bufferStream = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (workStore.invalidDynamicUsageError) {
        controller.error(workStore.invalidDynamicUsageError)
      } else if (idx < buffer.length) {
        controller.enqueue(buffer[idx++].slice())
      } else if (errors.length > 0) {
        // TODO: Should we use AggregateError here?
        controller.error(errors[0])
      } else {
        controller.close()
      }
    },
  })

  const collectedTags = innerCacheStore.tags

  const isPrivateCacheInDev = Boolean(
    process.env.__NEXT_DEV_SERVER && cacheContext.kind === 'private'
  )

  // In development, force a dynamic cache life (`revalidate: 0`, `expire:
  // MIN_PRERENDERABLE_EXPIRE`) for private caches, which have no real backing
  // handler. The zero revalidate makes every read serve stale-while-revalidate
  // (regenerating a fresh entry in the background), and
  // `MIN_PRERENDERABLE_EXPIRE` (5 minutes) caps how long an entry lingers in
  // the dedicated in-memory private handler. It is the shortest `expire` that
  // isn't treated as dynamic; a smaller `expire` would exclude the entry from
  // prerenders. Two other cases deliberately do NOT force this and keep their
  // resolved cache life, relying instead on the dev handler's minimum retention
  // and a dev revalidation (see the cache-hit path below) to keep reloads fast
  // and fresh. The size-0 case (`cacheMaxMemorySize: 0`) keeps its life so the
  // entry can be considered prerenderable instead of being misread as a dynamic
  // hole. An explicit short-`expire` public cache (e.g. `cacheLife({ expire: 0
  // })`) keeps its life so it stays correctly excluded from static prerenders
  // via its real `expire` while a reload still hits the cache; forcing
  // `revalidate: 0` here would instead corrupt the cache life propagated to an
  // enclosing cache and trigger the nested-dynamic error. A cache backed by a
  // custom handler keeps its real cache life too, since that handler owns it.
  const forceDynamicCacheLifeInDev = isPrivateCacheInDev

  // If cacheLife() was used to set an explicit revalidate/expire/stale time we
  // use that. Otherwise, we use the lowest of all inner fetch(),
  // unstable_cache() or nested "use cache", if they're lower than our default.
  const collectedRevalidate = forceDynamicCacheLifeInDev
    ? 0
    : innerCacheStore.explicitRevalidate !== undefined
      ? innerCacheStore.explicitRevalidate
      : innerCacheStore.revalidate
  const collectedExpire = forceDynamicCacheLifeInDev
    ? MIN_PRERENDERABLE_EXPIRE
    : innerCacheStore.explicitExpire !== undefined
      ? innerCacheStore.explicitExpire
      : innerCacheStore.expire
  const collectedStale =
    innerCacheStore.explicitStale !== undefined
      ? innerCacheStore.explicitStale
      : innerCacheStore.stale

  const entry: CacheEntry = {
    value: bufferStream,
    timestamp: startTime,
    revalidate: collectedRevalidate,
    expire: collectedExpire,
    stale: collectedStale,
    tags: collectedTags === null ? [] : collectedTags,
  }

  const collected: CollectedCacheResult = {
    entry,
    hasExplicitRevalidate: innerCacheStore.explicitRevalidate !== undefined,
    hasExplicitExpire: innerCacheStore.explicitExpire !== undefined,
    readRootParamNames: innerCacheStore.readRootParamNames,
    // The store accumulates this from nested public caches that propagated a
    // dynamic life into us.
    dynamicNestedCacheError:
      innerCacheStore.type === 'cache'
        ? innerCacheStore.dynamicNestedCacheError
        : undefined,
  }

  if (!cacheContext.skipPropagation) {
    maybePropagateCacheEntryMetadata(cacheContext, {
      tags: collected.entry.tags,
      revalidate: collected.entry.revalidate,
      expire: collected.entry.expire,
      stale: collected.entry.stale,
      timestamp: collected.entry.timestamp,
      hasExplicitRevalidate: collected.hasExplicitRevalidate,
      hasExplicitExpire: collected.hasExplicitExpire,
      readRootParamNames: collected.readRootParamNames,
      dynamicNestedCacheError: collected.dynamicNestedCacheError,
    })

    const cacheSignal = getCacheSignal(cacheContext.outerWorkUnitStore)
    if (cacheSignal) {
      cacheSignal.endRead()
    }
  }

  return collected
}

type GenerateCacheEntryResult =
  | {
      readonly type: 'cached'
      readonly bufferedStream: BufferedStream
      readonly pendingCacheResult: Promise<CollectedCacheResult>
    }
  | {
      readonly type: 'cached-plain'
      readonly cloned: ClonedPlainCacheValue
      readonly metadata: CacheResultMetadata
      readonly readRootParamNames: Set<string>
    }
  | {
      readonly type: 'prerender-dynamic'
      readonly reason: typeof FALLBACK_PARAMS | typeof RUNTIME_DATA
      readonly hangingPromise: Promise<never>
    }

async function generateCacheEntryImpl(
  workStore: WorkStore,
  cacheContext: CacheContext,
  innerCacheStore: UseCacheStore,
  clientReferenceManifest: DeepReadonly<ClientReferenceManifest>,
  encodedArguments: FormData | string,
  plainCacheKey: PlainEncodedCacheKey | null,
  fn: (...args: unknown[]) => Promise<unknown>,
  timeoutError: UseCacheTimeoutError | undefined,
  deadlockError: UseCacheDeadlockError | undefined,
  allowDirectPlainValue: boolean,
  preClonedPlainArgs: PreClonedPlainArgs | undefined
): Promise<GenerateCacheEntryResult> {
  const outerWorkUnitStore = cacheContext.outerWorkUnitStore
  const useDirectPlainPath =
    allowDirectPlainValue &&
    !process.env.__NEXT_DEV_SERVER &&
    outerWorkUnitStore.type === 'request'

  // On the direct plain-JSON path with pre-cloned args, defer allocating
  // `serverTemporaryReferences` until we actually fall back to React Flight
  // (their exact `"0:1:..."` paths are already captured in
  // `preClonedPlainArgs.objectRefs` before `fn` runs). When decoding from
  // `plainCacheKey`, populate `temporaryReferences` up front so mutations or
  // property deletions by `fn` cannot lose `$T` identity on fallback.
  let temporaryReferences =
    useDirectPlainPath && preClonedPlainArgs !== undefined
      ? undefined
      : createServerTemporaryReferenceSet()

  const plainDecoded =
    preClonedPlainArgs === undefined && plainCacheKey !== null
      ? decodePlainCacheKeyParts<CacheKeyParts>(
          plainCacheKey,
          temporaryReferences
        )
      : null

  const args =
    preClonedPlainArgs !== undefined
      ? preClonedPlainArgs.args
      : plainDecoded !== null
        ? plainDecoded[1]
        : (typeof encodedArguments === 'string'
            ? await decodeReply<CacheKeyParts>(
                encodedArguments,
                getServerModuleMap(),
                {
                  temporaryReferences: (temporaryReferences ??=
                    createServerTemporaryReferenceSet()),
                }
              )
            : await decodeReplyFromAsyncIterable<CacheKeyParts>(
                {
                  async *[Symbol.asyncIterator]() {
                    for (const entry of encodedArguments) {
                      yield entry
                    }

                    switch (outerWorkUnitStore.type) {
                      case 'prerender-runtime':
                      case 'prerender':
                        // The encoded arguments might contain hanging promises. In
                        // this case we don't want to reject with "Error: Connection
                        // closed.", so we intentionally keep the iterable alive. This
                        // is similar to the halting trick that we do while rendering.
                        await new Promise<void>((resolve) => {
                          if (outerWorkUnitStore.renderSignal.aborted) {
                            resolve()
                          } else {
                            outerWorkUnitStore.renderSignal.addEventListener(
                              'abort',
                              () => resolve(),
                              { once: true }
                            )
                          }
                        })
                        break
                      case 'prerender-legacy':
                      case 'request':
                      case 'cache':
                      case 'private-cache':
                      case 'unstable-cache':
                      case 'build-time-generator':
                        break
                      default:
                        outerWorkUnitStore satisfies never
                    }
                  },
                },
                getServerModuleMap(),
                {
                  temporaryReferences: (temporaryReferences ??=
                    createServerTemporaryReferenceSet()),
                }
              )
          )[1]

  // Track the timestamp when we started computing the result.
  const startTime = performance.timeOrigin + performance.now()

  // Direct plain-JSON fast path for production request fills: execute `fn`
  // inside an isolated React cache scope (supporting `React.cache()` and
  // `React.cacheSignal()`) without spinning up a React Flight render. If `fn`
  // returns a plain JSON / `undefined` value, return the cloned result
  // directly and encode Flight bytes lazily only if persistence / RDC /
  // joiners need them. If `fn` returns JSX, a Promise, binary data, a `$T`
  // argument reference, or throws, fall back to `renderToReadableStream` with
  // the already-settled result so `fn` is never executed twice.
  let directFallbackPromise: Promise<unknown> | undefined
  let directScopeForFallback: DirectCacheScope | undefined

  if (useDirectPlainPath) {
    const directScope: DirectCacheScope = {
      cache: null,
      controller: null,
      handoffToFlight: false,
    }
    let rawValue: unknown
    let fnError: unknown
    let didThrow = false

    try {
      rawValue = await invokeInDirectCacheScope(directScope, fn, args)
    } catch (error) {
      didThrow = true
      fnError = error
    }

    if (!didThrow) {
      const excludedArgObjects =
        rawValue !== null && typeof rawValue === 'object'
          ? preClonedPlainArgs !== undefined
            ? preClonedPlainArgs.objectRefs
            : temporaryReferences !== undefined
              ? (temporaryReferences as unknown as WeakMap<object, string>)
              : collectPlainObjectReferences(args)
          : undefined
      const cloned = tryClonePlainCacheValue(rawValue, excludedArgObjects)
      if (cloned !== null) {
        abortDirectCacheScope(directScope)

        while (innerCacheStore.pendingNestedCacheMetadata.size > 0) {
          await Promise.allSettled(innerCacheStore.pendingNestedCacheMetadata)
        }

        const collectedRevalidate =
          innerCacheStore.explicitRevalidate !== undefined
            ? innerCacheStore.explicitRevalidate
            : innerCacheStore.revalidate
        const collectedExpire =
          innerCacheStore.explicitExpire !== undefined
            ? innerCacheStore.explicitExpire
            : innerCacheStore.expire
        const collectedStale =
          innerCacheStore.explicitStale !== undefined
            ? innerCacheStore.explicitStale
            : innerCacheStore.stale
        const collectedTags =
          innerCacheStore.tags === null ? [] : innerCacheStore.tags

        const metadata: CacheResultMetadata = {
          tags: collectedTags,
          revalidate: collectedRevalidate,
          expire: collectedExpire,
          stale: collectedStale,
          timestamp: startTime,
          hasExplicitRevalidate:
            innerCacheStore.explicitRevalidate !== undefined,
          hasExplicitExpire: innerCacheStore.explicitExpire !== undefined,
          readRootParamNames: innerCacheStore.readRootParamNames,
          dynamicNestedCacheError:
            innerCacheStore.type === 'cache'
              ? innerCacheStore.dynamicNestedCacheError
              : undefined,
        }

        if (!cacheContext.skipPropagation) {
          maybePropagateCacheEntryMetadata(cacheContext, metadata)
          getCacheSignal(cacheContext.outerWorkUnitStore)?.endRead()
        }

        return {
          type: 'cached-plain',
          cloned,
          metadata,
          readRootParamNames: innerCacheStore.readRootParamNames,
        }
      }

      if (nonPlainCacheFunctionIds.size < MAX_NON_PLAIN_CACHE_FUNCTION_IDS) {
        nonPlainCacheFunctionIds.add(cacheContext.functionId)
      }
      if (temporaryReferences === undefined) {
        temporaryReferences = createServerTemporaryReferenceSet()
        if (preClonedPlainArgs !== undefined) {
          if (temporaryReferences instanceof WeakMap) {
            if (preClonedPlainArgs.objectRefs !== undefined) {
              for (const [obj, path] of preClonedPlainArgs.objectRefs) {
                temporaryReferences.set(obj, path)
              }
            }
            populateServerTemporaryReferences(
              [
                cacheContext.functionId,
                null,
                preClonedPlainArgs.implementationPart,
              ],
              temporaryReferences
            )
          }
        } else if (plainDecoded !== null) {
          populateServerTemporaryReferences(plainDecoded, temporaryReferences)
        }
      }
      directFallbackPromise = Promise.resolve(rawValue)
      if (
        directScope.cache !== null ||
        directScope.controller !== null ||
        directScope.usedId === true
      ) {
        directScope.handoffToFlight = true
        directScopeForFallback = directScope
      }
    } else {
      abortDirectCacheScope(directScope)
      if (temporaryReferences === undefined) {
        temporaryReferences = createServerTemporaryReferenceSet()
        if (preClonedPlainArgs !== undefined) {
          if (temporaryReferences instanceof WeakMap) {
            if (preClonedPlainArgs.objectRefs !== undefined) {
              for (const [obj, path] of preClonedPlainArgs.objectRefs) {
                temporaryReferences.set(obj, path)
              }
            }
            populateServerTemporaryReferences(
              [
                cacheContext.functionId,
                null,
                preClonedPlainArgs.implementationPart,
              ],
              temporaryReferences
            )
          }
        } else if (plainDecoded !== null) {
          populateServerTemporaryReferences(plainDecoded, temporaryReferences)
        }
      }
      directFallbackPromise = Promise.reject(fnError)
      directFallbackPromise.catch(ignoreReject)
    }
  }

  // Invoke the inner function to load a new result. We delay the invocation
  // though, until React awaits the promise so that React's request store (ALS)
  // is available when the function is invoked. This allows us, for example, to
  // capture logs so that we can later replay them.
  const resultPromise =
    directFallbackPromise ?? createLazyResult(fn.bind(null, ...args))

  const errors: Array<unknown> = []

  // In the "Cache" environment, we only need to make sure that the error
  // digests are handled correctly. Error formatting and reporting is not
  // necessary here; the errors are encoded in the stream, and will be reported
  // in the "Server" environment.
  const handleError = createReactServerErrorHandler(
    process.env.NODE_ENV === 'development',
    workStore.isBuildTimePrerendering ?? false,
    workStore.reactServerErrorsByDigest,
    (error) => {
      // In production, we log the original error here. It gets a digest that
      // can be used to associate the error with the obfuscated error that might
      // be logged if the error is caught. In development, we prefer logging the
      // transported error in the server environment. It's not obfuscated and
      // also includes the (dev-only) environment name.
      if (process.env.NODE_ENV === 'production') {
        Log.error(error)
      }

      errors.push(error)
    }
  )

  let stream: ReadableStream<Uint8Array>
  let devTimeoutAbortController: AbortController | undefined

  switch (outerWorkUnitStore.type) {
    case 'cache':
    case 'prerender-runtime':
    case 'prerender': {
      const prerenderStore =
        outerWorkUnitStore.type === 'cache'
          ? outerWorkUnitStore.fallbackRootParamsPrerender
          : outerWorkUnitStore

      if (prerenderStore === null) {
        stream = renderToReadableStream(
          resultPromise,
          clientReferenceManifest.clientModules,
          {
            environmentName: 'Cache',
            filterStackFrame,
            temporaryReferences,
            onError: handleError,
          }
        )
        break
      }

      const timeoutAbortController = new AbortController()
      const timer = setTimeout(
        () => {
          const error = getTimeoutError(timeoutError)
          workStore.invalidDynamicUsageError = error
          timeoutAbortController.abort(error)
        },
        getUseCacheFillTimeoutMs(workStore, prerenderStore.type)
      )

      const dynamicAccessStore = dynamicAccessAsyncStorage.getStore()
      const dynamicAccessAbortSignal =
        dynamicAccessStore?.abortController.signal

      const abortSignal = dynamicAccessAbortSignal
        ? AbortSignal.any([
            dynamicAccessAbortSignal,
            timeoutAbortController.signal,
          ])
        : timeoutAbortController.signal

      const { prelude } = await prerender(
        resultPromise,
        clientReferenceManifest.clientModules,
        {
          environmentName: 'Cache',
          filterStackFrame,
          signal: abortSignal,
          temporaryReferences,
          onError(error) {
            if (abortSignal.aborted && abortSignal.reason === error) {
              return undefined
            }

            return handleError(error)
          },
        }
      )

      clearTimeout(timer)
      const didTimeout = timeoutAbortController.signal.aborted
      if (dynamicAccessAbortSignal) {
        // Release React's listener from the composite signal.
        timeoutAbortController.abort()
      }

      if (didTimeout) {
        // When the timeout is reached we always error the stream. Even for
        // fallback shell prerenders we don't want to return a hanging promise,
        // which would allow the function to become a dynamic hole. Because that
        // would mean that a non-empty shell could be generated which would be
        // subject to revalidation, and we don't want to create long
        // revalidation times.
        stream = new ReadableStream({
          start(controller) {
            controller.error(timeoutAbortController.signal.reason)
          },
        })
      } else if (dynamicAccessAbortSignal?.aborted) {
        const reason = dynamicAccessStore?.reason ?? 'runtime'
        const makeHangingPromise =
          reason === 'fallback-params'
            ? makeFallbackParamsHangingPromise
            : makeURLDataHangingPromise
        if (
          innerCacheStore.type === 'cache' &&
          innerCacheStore.fallbackRootParamsPrerender !== null
        ) {
          // No entry is collected for an aborted fill. Still remember the
          // roots actually read so a concrete request won't join this result
          // under the coarse key. Propagate them through aborted parents too.
          addKnownRootParamNames(
            cacheContext.functionId,
            innerCacheStore.readRootParamNames
          )
          const hangingPromise = trackPromiseUsed(
            makeHangingPromise<never>(
              prerenderStore.renderSignal,
              workStore.route,
              'dynamic "use cache"',
              // The single wrapper below tracks access when consumed.
              null
            ),
            () => {
              if (reason === 'fallback-params') {
                trackFallbackParamsAccessed(
                  prerenderStore,
                  'dynamic "use cache"'
                )
              } else {
                trackURLDataAccessed(prerenderStore, 'dynamic "use cache"')
              }
              // The result may also be consumed by a deduped invocation, so
              // record dependencies against the cache consuming it now.
              const consumer = workUnitAsyncStorage.getStore()
              if (consumer !== undefined && consumer.type === 'cache') {
                for (const name of innerCacheStore.readRootParamNames) {
                  consumer.readRootParamNames.add(name)
                }
              }
              // Only a cache consuming this result must suspend. Do not share
              // cancellation with independent sibling cache fills.
              abortOnDynamicAccess(reason, dynamicAccessAbortSignal.reason)
            }
          )
          getCacheSignal(outerWorkUnitStore)?.endRead()
          return {
            type: 'prerender-dynamic',
            reason:
              reason === 'fallback-params' ? FALLBACK_PARAMS : RUNTIME_DATA,
            hangingPromise,
          }
        }

        // If the prerender is aborted because of dynamic access (e.g. reading
        // fallback params), we return a hanging promise. This essentially makes
        // the "use cache" function dynamic.
        const hangingPromise = makeHangingPromise<never>(
          prerenderStore.renderSignal,
          workStore.route,
          'dynamic "use cache"',
          outerWorkUnitStore
        )

        getCacheSignal(outerWorkUnitStore)?.endRead()

        return {
          type: 'prerender-dynamic',
          reason: reason === 'fallback-params' ? FALLBACK_PARAMS : RUNTIME_DATA,
          hangingPromise,
        }
      } else {
        stream = prelude
      }
      break
    }
    case 'request':
      // TODO: We should just check if the render is abandonable. This is
      // relevant in restart-on-cache-miss in general, so when we implement that
      // for cached navs, it'll also be needed in prod
      if (process.env.__NEXT_DEV_SERVER && outerWorkUnitStore.cacheSignal) {
        const stagedRendering = outerWorkUnitStore.stagedRendering

        // Capture the render stage at the start of this cache read, before the
        // yield below. A streamed staged render advances its controller on its
        // own schedule, independently of this read, so by the time the yield
        // resolves the controller may have raced ahead to the Dynamic stage even
        // though the read began in an earlier (prerender) stage.
        const stageAtReadStart = stagedRendering?.currentStage

        // If we're filling caches for a staged render, make sure that it takes
        // at least a task, so we'll always notice a cache miss between stages.
        //
        // TODO(restart-on-cache-miss): This is suboptimal. Ideally microtasky
        // caches wouldn't register as a miss, but short-lived caches are only
        // omitted correctly when read back in a separate render (now the
        // background validation render, not a restart of the streamed
        // response), so forcing the miss is the best we can do until that's
        // refactored.
        await new Promise((resolve) => setTimeout(resolve))

        // Start a cache-fill timeout so a hanging `'use cache'` entry surfaces
        // the same error in dev as during prerender. Cleared when
        // pendingCacheResult settles.
        //
        // Skip the timeout only when the read began in the Dynamic stage, which
        // mirrors prerender: a cache guarded by e.g. `await connection()` is a
        // legitimate dynamic hole and isn't executed there. We use the stage
        // captured at read start, not the current one, because the staged render
        // may have advanced past it during the yield above.
        if (stageAtReadStart !== RenderStage.Dynamic) {
          const devRenderAbortController = new AbortController()
          const fillTimeoutMs = getUseCacheFillTimeoutMs(
            workStore,
            outerWorkUnitStore.type
          )
          const fillDeadlineAt = performance.now() + fillTimeoutMs
          const devRenderTimeoutTimer = setTimeout(() => {
            const error = getTimeoutError(timeoutError)
            workStore.invalidDynamicUsageError = error
            devRenderAbortController.abort(error)
          }, fillTimeoutMs)

          devTimeoutAbortController = new AbortController()
          devTimeoutAbortController.signal.addEventListener(
            'abort',
            () => {
              clearTimeout(devRenderTimeoutTimer)
            },
            { once: true }
          )

          stream = renderToReadableStream(
            resultPromise,
            clientReferenceManifest.clientModules,
            {
              environmentName: 'Cache',
              filterStackFrame,
              signal: devRenderAbortController.signal,
              temporaryReferences,
              onError(error) {
                if (
                  devRenderAbortController.signal.aborted &&
                  devRenderAbortController.signal.reason === error &&
                  error instanceof Error
                ) {
                  // The abort reason is the same error stored as
                  // `workStore.invalidDynamicUsageError` (a fill timeout or
                  // deadlock). Register it under a digest and return that
                  // digest, so the error that surfaces on the consumer side of
                  // this Flight boundary carries it and the outer render's
                  // handler can recover *this* object via
                  // `reactServerErrorsByDigest`.
                  //
                  // We deliberately do not set `error.digest` here: whether the
                  // error actually surfaces (vs. being caught in userland) is
                  // the consumer's decision, so the "surfaced" mark is left to
                  // the outer handler.
                  const digest = stringHash(
                    error.message + (error.stack || '')
                  ).toString()

                  workStore.reactServerErrorsByDigest.set(
                    digest,
                    error as DigestedError
                  )

                  return digest
                }

                return handleError(error)
              },
            }
          )

          // `require` (rather than a top-level import) so the bundler can
          // tree-shake the probe scheduler out of the production runtime, where
          // this whole dev-server-gated branch is dead code.
          const { setupProbeScheduler } =
            require('./use-cache-probe-scheduler') as typeof import('./use-cache-probe-scheduler')
          stream = setupProbeScheduler({
            workStore,
            outerRequestStore: outerWorkUnitStore,
            cacheContext,
            encodedArguments,
            fillDeadlineAt,
            stream,
            abortSignal: AbortSignal.any([
              devRenderAbortController.signal,
              devTimeoutAbortController.signal,
            ]),
            onProbeCompleted() {
              const error =
                deadlockError ??
                new InvariantError(
                  '`deadlockError` should be constructed inside `cache()` before reaching the probe scheduler.'
                )
              workStore.invalidDynamicUsageError = error
              devRenderAbortController.abort(error)
            },
          })
          break
        }
      }
    // fallthrough
    case 'prerender-legacy':
    case 'private-cache':
    case 'unstable-cache':
    case 'build-time-generator':
      stream =
        directScopeForFallback !== undefined
          ? runInDirectCacheScope(directScopeForFallback, () =>
              renderToReadableStream(
                resultPromise,
                clientReferenceManifest.clientModules,
                {
                  environmentName: 'Cache',
                  filterStackFrame,
                  temporaryReferences,
                  onError: handleError,
                  ...(directScopeForFallback.usedId
                    ? { identifierPrefix: 'c' }
                    : undefined),
                }
              )
            )
          : renderToReadableStream(
              resultPromise,
              clientReferenceManifest.clientModules,
              {
                environmentName: 'Cache',
                filterStackFrame,
                temporaryReferences,
                onError: handleError,
              }
            )
      break
    default:
      return outerWorkUnitStore satisfies never
  }

  const bufferedStream = new BufferedStream()

  const pendingCacheResult = collectResult(
    stream,
    bufferedStream,
    workStore,
    cacheContext,
    innerCacheStore,
    startTime,
    errors
  ).finally(() => {
    devTimeoutAbortController?.abort()
    if (directScopeForFallback !== undefined) {
      directScopeForFallback.handoffToFlight = false
      abortDirectCacheScope(directScopeForFallback)
    }
  })

  return {
    type: 'cached',
    // Return the buffered stream as we're creating it. This means that if it ends up
    // erroring we cannot return a stale-if-error version but it allows
    // streaming back the result earlier without chaining `ReadableStream.tee()`.
    bufferedStream,
    pendingCacheResult,
  }
}

function cloneCacheResult(
  result: CollectedCacheResult
): [CollectedCacheResult, CollectedCacheResult] {
  const [entryA, entryB] = cloneCacheEntry(result.entry)
  return [
    {
      entry: entryA,
      hasExplicitRevalidate: result.hasExplicitRevalidate,
      hasExplicitExpire: result.hasExplicitExpire,
      readRootParamNames: result.readRootParamNames,
      dynamicNestedCacheError: result.dynamicNestedCacheError,
    },
    {
      entry: entryB,
      hasExplicitRevalidate: result.hasExplicitRevalidate,
      hasExplicitExpire: result.hasExplicitExpire,
      readRootParamNames: result.readRootParamNames,
      dynamicNestedCacheError: result.dynamicNestedCacheError,
    },
  ]
}

async function clonePendingCacheResult(
  pendingCacheResult: Promise<CollectedCacheResult>
): Promise<[CollectedCacheResult, CollectedCacheResult]> {
  const result = await pendingCacheResult
  return cloneCacheResult(result)
}

async function getNthCacheResult(
  split: Promise<[CollectedCacheResult, CollectedCacheResult]>,
  i: number
): Promise<CollectedCacheResult> {
  return (await split)[i]
}

async function encodeFormData(formData: FormData): Promise<string> {
  let result = ''
  for (let [key, value] of formData) {
    // We don't need this key to be serializable but from a security perspective it should not be
    // possible to generate a string that looks the same from a different structure. To ensure this
    // we need a delimeter between fields but just using a delimeter is not enough since a string
    // might contain that delimeter. We use the length of each field as the delimeter to avoid
    // escaping the values.
    result += key.length.toString(16) + ':' + key
    if (typeof value === 'string') {
      result += value.length.toString(16) + ':' + value
    } else {
      // The FormData might contain binary data that is not valid UTF-8 so this cache
      // key may generate a UCS-2 string. Passing this to another service needs to be
      // aware that the key might not be compatible.
      const arrayBuffer = await value.arrayBuffer()
      let stringValue
      if (arrayBuffer.byteLength % 2 === 0) {
        stringValue = String.fromCodePoint(...new Uint16Array(arrayBuffer))
      } else {
        stringValue =
          String.fromCodePoint(
            ...new Uint16Array(arrayBuffer, 0, (arrayBuffer.byteLength - 1) / 2)
          ) +
          String.fromCodePoint(
            new Uint8Array(arrayBuffer, arrayBuffer.byteLength - 1, 1)[0]
          )
      }
      // 'B' cannot appear in a string field's lowercase hex length prefix, so
      // it unambiguously marks a binary field. The byte length keeps the field
      // self-delimiting: n bytes occupy ceil(n/2) code units while a string
      // field of length n occupies n, which would let a string value absorb
      // the framing of subsequent fields.
      // The name and type are part of the key because the cached function
      // observes them. lastModified is excluded: it defaults to the
      // construction time and does not survive multipart submission.
      result +=
        'B' +
        value.name.length.toString(16) +
        ':' +
        value.name +
        value.type.length.toString(16) +
        ':' +
        value.type +
        arrayBuffer.byteLength.toString(16) +
        ':' +
        stringValue
    }
  }
  return result
}

function createTrackedReadableStream(
  stream: ReadableStream,
  cacheSignal: CacheSignal
) {
  const reader = stream.getReader()
  // End the read exactly once, whether the stream finishes, errors, or is
  // canceled: a read that never ends keeps `cacheReady()` from resolving, and a
  // second `endRead()` would unbalance the signal.
  let readEnded = false
  const endRead = () => {
    if (!readEnded) {
      readEnded = true
      cacheSignal.endRead()
    }
  }
  return new ReadableStream({
    async pull(controller) {
      try {
        const { done, value } = await reader.read()
        if (done) {
          controller.close()
          endRead()
        } else {
          controller.enqueue(value)
        }
      } catch (error) {
        endRead()
        throw error
      }
    },
    cancel(reason) {
      endRead()
      return reader.cancel(reason)
    },
  })
}

/**
 * Returns the timeout error that `cache()` constructed for this call, or an
 * `InvariantError` if `canCacheFillTimeOut` claimed that the fill can't time
 * out.
 */
function getTimeoutError(timeoutError: UseCacheTimeoutError | undefined) {
  return (
    timeoutError ??
    new InvariantError(
      '`timeoutError` should be constructed inside `cache()` whenever the cache fill can time out. `canCacheFillTimeOut` is out of sync with the fill timeouts.'
    )
  )
}

/**
 * Whether a cache fill started from this context can hit the fill timeout,
 * i.e. whether `generateCacheEntryImpl` (or the probe mode branch of `cache`)
 * will arm a timer that throws the `UseCacheTimeoutError`. This must stay in
 * sync with those timers. In particular it is false for production request
 * renders, where cache hits are most common.
 */
function canCacheFillTimeOut(
  workStore: WorkStore,
  workUnitStore: WorkUnitStore
): boolean {
  if (process.env.__NEXT_DEV_SERVER && workStore.useCacheProbeMode) {
    return true
  }

  switch (workUnitStore.type) {
    case 'prerender':
    case 'prerender-runtime':
      return true
    case 'cache':
      return workUnitStore.fallbackRootParamsPrerender !== null
    case 'request':
      return !!(process.env.__NEXT_DEV_SERVER && workUnitStore.cacheSignal)
    case 'prerender-legacy':
    case 'prerender-client':
    case 'validation-client':
    case 'private-cache':
    case 'unstable-cache':
    case 'build-time-generator':
      return false
    default:
      workUnitStore satisfies never
      return false
  }
}

/**
 * Creates an error whose stack starts at the caller of `cache`. Must be called
 * synchronously from `cache`.
 */
function createErrorAtCacheCallSite<T extends Error>(
  ErrorClass: new (route: string) => T,
  route: string
): T {
  // Capturing a stack trace is the expensive part of creating an error, and
  // the one that the constructor captures would be replaced right away by the
  // one that starts at the caller of `cache`. So only capture the latter.
  const stackTraceLimit = Error.stackTraceLimit
  Error.stackTraceLimit = 0
  let error: T
  try {
    error = new ErrorClass(route)
  } finally {
    Error.stackTraceLimit = stackTraceLimit
  }
  Error.captureStackTrace(error, cache)
  applyOwnerStack(error)
  return error
}

/**
 * Whether the dev-server's hang-detection probe scheduler (the only thrower of
 * the `UseCacheDeadlockError`) can be set up for a cache fill started from this
 * context. This must stay in sync with `generateCacheEntryImpl`.
 */
function canCacheFillDeadlock(workUnitStore: WorkUnitStore): boolean {
  switch (workUnitStore.type) {
    case 'request':
      return !!workUnitStore.cacheSignal
    case 'prerender':
    case 'prerender-runtime':
    case 'cache':
    case 'prerender-legacy':
    case 'prerender-client':
    case 'validation-client':
    case 'private-cache':
    case 'unstable-cache':
    case 'build-time-generator':
      return false
    default:
      workUnitStore satisfies never
      return false
  }
}

function isNonValidationRequestStore(workUnitStore: WorkUnitStore): boolean {
  switch (workUnitStore.type) {
    case 'request':
      return !isValidationRender(workUnitStore)
    case 'prerender':
    case 'prerender-runtime':
    case 'prerender-legacy':
    case 'prerender-client':
    case 'validation-client':
    case 'cache':
    case 'private-cache':
    case 'unstable-cache':
    case 'build-time-generator':
      return false
    default:
      workUnitStore satisfies never
      return false
  }
}

function wrapAsInvalidDynamicUsageError(
  workStore: WorkStore,
  error: Error
): Error {
  Error.captureStackTrace(error, cache)
  workStore.invalidDynamicUsageError ??= error
  return error
}

export async function cache(
  kind: string,
  id: string,
  boundArgsLength: number,
  originalFn: (...args: unknown[]) => Promise<unknown>,
  args: unknown[]
) {
  const isPrivate = kind === 'private'

  // The default handler kind corresponds to the bare 'use cache' directive.
  const logPrefix = kind === 'default' ? `'use cache'` : `'use cache: ${kind}'`

  const workStore = workAsyncStorage.getStore()
  if (workStore === undefined) {
    throw new Error(
      '"use cache" cannot be used outside of App Router. Expected a WorkStore.'
    )
  }

  const workUnitStore = workUnitAsyncStorage.getStore()
  if (workUnitStore === undefined) {
    throw new InvariantError(
      '"use cache" cannot be used outside of App Router. Expected a WorkUnitStore.'
    )
  }

  // In a prerender, tasky IO may result in cache reads that start
  // after the prerender has already been aborted:
  //
  //   await setTimeout(100)  // we can't abort this uncached IO...
  //   await cachedData()     // ...so we'll still get here even though the prerender aborted
  //
  // The prerender is over, so we should just return an erroring promise.
  // (NOTE: we also shouldn't fill this cache, because it's behind uncached IO,
  // so semantically it is not part of the prerender)
  switch (workUnitStore.type) {
    case 'prerender':
    case 'prerender-runtime': {
      if (workUnitStore.renderSignal.aborted) {
        // We don't know if the cache itself is dynamic or runtime data,
        // but the prerender is over, so it doesn't need to participate
        // in runtime data tracking at all.
        return makeUntrackedHangingPromise<never>(
          workUnitStore.renderSignal,
          workStore.route,
          '"use cache" called after prerender ended'
        )
      }
      break
    }
    case 'prerender-legacy':
    case 'prerender-client':
    case 'validation-client':
    case 'request':
    case 'cache':
    case 'private-cache':
    case 'unstable-cache':
    case 'build-time-generator':
      break
    default:
      workUnitStore satisfies never
  }

  // Probe re-executions (the dev-server's hang-detection worker) short-circuit
  // further down before any handler is consulted, so we skip handler selection
  // entirely and the worker can boot without registering handlers at all.
  let cacheHandler: CacheReadWriteHandler | undefined
  if (workStore.useCacheProbeMode === undefined) {
    if (isPrivate) {
      // Private caches normally go to the Resume Data Cache (RDC), not a cache
      // handler. In development we additionally persist them in a dedicated
      // built-in in-memory handler so that reloads are fast.
      if (process.env.__NEXT_DEV_SERVER) {
        cacheHandler = getPrivateCacheHandler()
      }
    } else {
      const handler = getCacheHandler(kind)
      if (!handler) {
        throw new Error('Unknown cache handler: ' + kind)
      }

      // In development, a user-configured (custom) handler may be slow or
      // remote, so we read through a tiered handler that puts a built-in
      // in-memory front in front of it to keep cache hits microtask-fast.
      // Built-in handlers (the default handler, and its size-0 replacement) are
      // already in-memory and used directly.
      if (process.env.__NEXT_DEV_SERVER && isCustomCacheHandler(kind)) {
        // A custom kind always has a dev tiered handler: it is created in the
        // same `setCacheHandler` call that makes `isCustomCacheHandler` true.
        const tieredCacheHandler = getDevTieredCacheHandler(kind)

        if (!tieredCacheHandler) {
          throw new InvariantError(
            `Expected a dev tiered cache handler for kind "${kind}".`
          )
        }

        cacheHandler = tieredCacheHandler
      } else {
        cacheHandler = handler
      }
    }
  }

  // `Error.captureStackTrace` has to run while `cache()` is still on the
  // synchronous stack, otherwise the user's `'use cache'` invocation frames
  // would already be gone. That's why the errors below are constructed up here
  // rather than next to the triggers that actually consume them. Whether the
  // call is a cache hit is only known after an `await`, so we can't skip them
  // for hits, but we can skip them in contexts where they can never be thrown.

  let timeoutError: UseCacheTimeoutError | undefined
  if (canCacheFillTimeOut(workStore, workUnitStore)) {
    timeoutError = createErrorAtCacheCallSite(
      UseCacheTimeoutError,
      workStore.route
    )
  }

  // Only ever thrown by the dev-server's hang-detection probe scheduler, which
  // is only set up for dev request renders with a cache signal. The
  // `__NEXT_DEV_SERVER` gate lets the error class drop out of the production
  // runtime bundle.
  let deadlockError: UseCacheDeadlockError | undefined
  if (process.env.__NEXT_DEV_SERVER && canCacheFillDeadlock(workUnitStore)) {
    deadlockError = createErrorAtCacheCallSite(
      UseCacheDeadlockError,
      workStore.route
    )
  }

  const outerOwnerStack =
    process.env.NODE_ENV !== 'production'
      ? captureOuterOwnerStack(workUnitStore)
      : undefined

  const name = originalFn.name
  let fn = originalFn
  let cacheContext: CacheContext

  if (isPrivate) {
    const expression = '"use cache: private"'

    switch (workUnitStore.type) {
      // "use cache: private" is dynamic in prerendering contexts.
      case 'prerender':
        // Private caches can read request data. At this point we don't know
        // Whether it's going to use session data or URL data.
        // TODO(app-shells): This could be narrowed (and thus optimized) if we checked whether URL data
        // is included in the cache key, because it can only be passed in as arguments.
        return makeUnknownRuntimeDataHangingPromise(
          workUnitStore.renderSignal,
          workStore.route,
          expression,
          workUnitStore
        )
      case 'prerender-legacy':
        return throwToInterruptStaticGeneration(
          expression,
          workStore,
          workUnitStore
        )
      case 'prerender-client':
      case 'validation-client':
        throw new InvariantError(
          `${expression} must not be used within a client component. Next.js should be preventing ${expression} from being allowed in client components statically, but did not in this case.`
        )
      case 'unstable-cache': {
        throw wrapAsInvalidDynamicUsageError(
          workStore,
          createUseCachePrivateInsideUnstableCacheError(workStore.route)
        )
      }
      case 'cache': {
        throw wrapAsInvalidDynamicUsageError(
          workStore,
          createUseCachePrivateInsidePublicUseCacheError(workStore.route)
        )
      }
      case 'request':
      case 'prerender-runtime':
      case 'private-cache':
        cacheContext = {
          kind: 'private',
          outerWorkUnitStore: workUnitStore,
          skipPropagation: false,
          outerOwnerStack,
          functionId: id,
          handlerKind: kind,
        }
        break
      case 'build-time-generator':
        throw wrapAsInvalidDynamicUsageError(
          workStore,
          createUseCachePrivateOutsideRequestContextError(
            workStore.route,
            workUnitStore.functionName
          )
        )
      default:
        workUnitStore satisfies never
        // This is dead code, but without throwing an error here, TypeScript
        // will assume that cacheContext is used before being assigned.
        throw new InvariantError(`Unexpected work unit store.`)
    }
  } else {
    switch (workUnitStore.type) {
      case 'prerender-client':
      case 'validation-client':
        const expression = '"use cache"'
        throw new InvariantError(
          `${expression} must not be used within a client component. Next.js should be preventing ${expression} from being allowed in client components statically, but did not in this case.`
        )
      case 'cache': {
        // Eagerly capture this invocation's call site while still synchronous
        // in `cache()`. Used as `cause` of the nested-dynamic cache error
        // when the outer cache (whose body never re-runs during the final
        // prerender) throws. Only constructed when the parent is itself a
        // public `'use cache'` — otherwise this entry can never propagate
        // dynamism into that error and the allocation would be wasted. Private
        // parents are intentionally excluded: `'use cache: private'` is
        // dynamic-by-definition in prerendering and deferred to the runtime
        // stage in dev requests, so a public cache nested inside one never
        // triggers the throw upstream.
        const dynamicNestedCacheError = new NestedDynamicUseCacheError()
        Error.captureStackTrace(dynamicNestedCacheError, cache)
        applyOwnerStack(dynamicNestedCacheError)
        cacheContext = {
          kind: 'public',
          outerWorkUnitStore: workUnitStore,
          skipPropagation: false,
          outerOwnerStack,
          functionId: id,
          handlerKind: kind,
          dynamicNestedCacheError,
        }
        break
      }
      case 'prerender':
      case 'prerender-runtime':
      case 'prerender-legacy':
      case 'request':
      case 'private-cache':
      // TODO: We should probably forbid nesting "use cache" inside
      // unstable_cache. (fallthrough)
      case 'unstable-cache':
      case 'build-time-generator':
        cacheContext = {
          kind: 'public',
          outerWorkUnitStore: workUnitStore,
          skipPropagation: false,
          outerOwnerStack,
          functionId: id,
          handlerKind: kind,
          dynamicNestedCacheError: undefined,
        }
        break
      default:
        workUnitStore satisfies never
        // This is dead code, but without throwing an error here, TypeScript
        // will assume that cacheContext is used before being assigned.
        throw new InvariantError(`Unexpected work unit store.`)
    }
  }

  // Get the clientReferenceManifest while we're still in the outer Context.
  // In case getClientReferenceManifestSingleton is implemented using AsyncLocalStorage.
  const clientReferenceManifest = getClientReferenceManifest()

  const hangingInputAbortSignal = createHangingInputAbortSignal(workUnitStore)

  if (cacheContext.kind === 'private') {
    const { outerWorkUnitStore } = cacheContext
    switch (outerWorkUnitStore.type) {
      case 'prerender-runtime': {
        // In a runtime prerender, we have to make sure that APIs that would hang during a static prerender
        // are resolved with a delay, in the appropriate runtime stage.
        const stagedRendering = outerWorkUnitStore.stagedRendering
        if (stagedRendering) {
          await stagedRendering.waitForStage(
            RENDER_STAGES_BY_DATA_KIND.sessionData
          )
        }
        break
      }
      case 'request': {
        if (isValidationRender(outerWorkUnitStore)) {
          // Similar to runtime prerenders, private caches should not resolve in the static stage
          // of a validation request, so we delay them.
          await makeDevtoolsIOAwarePromise(
            undefined,
            outerWorkUnitStore,
            RENDER_STAGES_BY_DATA_KIND.sessionData
          )
        }
        break
      }
      case 'private-cache':
        break
      default: {
        outerWorkUnitStore satisfies never
      }
    }
  }

  let isPageOrLayoutSegmentFunction = false

  // For page and layout segment functions (i.e. the page/layout component,
  // or generateMetadata/generateViewport), the cache function is
  // overwritten, which allows us to apply special handling for params and
  // searchParams. For pages and layouts we're using the outer params prop,
  // and not the inner one that was serialized/deserialized. While it's not
  // generally true for "use cache" args, in the case of `params` the inner
  // and outer object are essentially equivalent, so this is safe to do
  // (including fallback params that are hanging promises). It allows us to
  // avoid waiting for the timeout, when prerendering a fallback shell of a
  // cached page or layout that awaits params.
  if (isPageSegmentFunction(args)) {
    isPageOrLayoutSegmentFunction = true

    const [
      { params: outerParams, searchParams: outerSearchParams },
      ...otherOuterArgs
    ] = args

    const props: UseCachePageInnerProps = {
      params: outerParams,
      // Omit searchParams and $$isPage.
    }

    if (isPrivate) {
      // Private caches allow accessing search params. We need to include
      // them in the serialized args and when generating the cache key.
      props.searchParams = outerSearchParams
    }

    args = [props, ...otherOuterArgs]

    fn = {
      [name]: async (_: UseCachePageInnerProps, ...otherInnerArgs: unknown[]) =>
        originalFn.apply(null, [
          {
            params: props.params,
            searchParams:
              // Preserve the original search params, if this cache can access them.
              // Notably, in a runtime shell private caches can resolve, but search params
              // will be hanging, and we need to preserve the original proxied promise object
              // to trigger `dynamicAccessAbortSignal` when they're accessed.
              props.searchParams ??
              // For public caches, search params are omitted from the cache
              // key (and the serialized args) to avoid mismatches between
              // prerendering and resuming a cached page that does not
              // access search params. This is also the reason why we're not
              // using a hanging promise for search params. For cached pages
              // that do access them, which is an invalid dynamic usage, we
              // need to ensure that an error is shown.
              makeErroringSearchParamsForUseCache(),
          },
          ...otherInnerArgs,
        ]),
    }[name] as (...args: unknown[]) => Promise<unknown>
  } else if (isLayoutSegmentFunction(args)) {
    isPageOrLayoutSegmentFunction = true

    const [
      { params: outerParams, $$isLayout, ...outerSlots },
      ...otherOuterArgs
    ] = args

    // Overwrite the props to omit $$isLayout. Note that slots are only
    // passed to the layout component (if any are defined), and not to
    // generateMetadata nor generateViewport. For those functions,
    // outerSlots/innerSlots is an empty object, which is fine because we're
    // just spreading it into the props.
    args = [{ params: outerParams, ...outerSlots }, ...otherOuterArgs]

    fn = {
      [name]: async (
        {
          params: _innerParams,
          ...innerSlots
        }: Omit<UseCacheLayoutProps, '$$isLayout'>,
        ...otherInnerArgs: unknown[]
      ) =>
        originalFn.apply(null, [
          { params: outerParams, ...innerSlots },
          ...otherInnerArgs,
        ]),
    }[name] as (...args: unknown[]) => Promise<unknown>
  }

  if (boundArgsLength > 0) {
    if (args.length === 0) {
      throw new InvariantError(
        `Expected the "use cache" function ${JSON.stringify(fn.name)} to receive its encrypted bound arguments as the first argument.`
      )
    }

    const encryptedBoundArgs = args.shift() as Promise<string>
    const boundArgs = await decryptActionBoundArgs(id, encryptedBoundArgs)

    if (!Array.isArray(boundArgs)) {
      throw new InvariantError(
        `Expected the bound arguments of "use cache" function ${JSON.stringify(fn.name)} to deserialize into an array, got ${typeof boundArgs} instead.`
      )
    }

    if (boundArgsLength !== boundArgs.length) {
      throw new InvariantError(
        `Expected the "use cache" function ${JSON.stringify(fn.name)} to receive ${boundArgsLength} bound arguments, got ${boundArgs.length} instead.`
      )
    }

    args.unshift(boundArgs)
  }

  let temporaryReferences:
    | ReturnType<typeof createClientTemporaryReferenceSet>
    | undefined
  let deferredClientTempRefs = false

  // The base serialized cache key doesn't include runtime env var state or the
  // cookies and headers that private caches are allowed to read. Env var state
  // only scopes the cache handler because the RDC must reuse entries across
  // rendering phases. In production private cache entries aren't stored in a
  // cache handler, only in the Resume Data Cache (RDC): private caches are only
  // used during dynamic requests and runtime prefetches; for dynamic requests
  // the RDC is immutable and excludes private caches, and for runtime prefetches
  // it's mutable but lives only as long as the request. In development private
  // caches are persisted across requests, so `cacheHandlerKeyBase` (below)
  // additionally scopes the handler key by the request's cookies and headers.
  const { implementationPart, runtimeEnvVarStateHash } =
    computeCacheKeyImplementationPart(workStore, workUnitStore, id)
  const cacheKeyParts: CacheKeyParts = [id, args, implementationPart]
  let didAwaitInCache = boundArgsLength > 0

  let encodedCacheKeyParts: FormData | string
  let plainCacheKey: PlainEncodedCacheKey | null = null

  switch (workUnitStore.type) {
    case 'prerender-runtime':
    // A runtime prerender may be a runtime shell, which does not have access to
    // params/searchParams, so we want to apply the same dynamic access logic
    // as we do in static prerenders.
    // fallthrough
    case 'prerender':
      if (!isPageOrLayoutSegmentFunction) {
        // If the "use cache" function is not a page or layout segment
        // function, we need to track dynamic access already when encoding
        // the arguments. If params are passed explicitly into a "use cache"
        // function (as opposed to receiving them automatically in a page or
        // layout), we assume that the params are also accessed. This allows
        // us to abort early, and treat the function as dynamic, instead of
        // waiting for the timeout to be reached.
        const dynamicAccessStore: DynamicAccessAsyncStore = {
          abortController: new AbortController(),
          reason: null,
        }

        didAwaitInCache = true
        encodedCacheKeyParts = await dynamicAccessAsyncStorage.run(
          dynamicAccessStore,
          encodeReply,
          cacheKeyParts,
          {
            temporaryReferences: (temporaryReferences ??=
              createClientTemporaryReferenceSet()),
            signal: hangingInputAbortSignal,
          }
        )

        if (dynamicAccessStore.abortController.signal.aborted) {
          const makeHangingPromise =
            dynamicAccessStore.reason === 'fallback-params'
              ? makeFallbackParamsHangingPromise
              : makeURLDataHangingPromise
          return makeHangingPromise(
            workUnitStore.renderSignal,
            workStore.route,
            'dynamic "use cache"',
            workUnitStore
          )
        }
        break
      }
    // fallthrough
    case 'prerender-legacy':
    case 'request':
    // TODO(restart-on-cache-miss): We need to handle params/searchParams on page components.
    // the promises will be tasky, so `encodeCacheKeyParts` will not resolve in the static stage.
    // We have not started a cache read at this point, so we might just miss the cache completely.
    // fallthrough
    case 'cache':
    case 'private-cache':
    case 'unstable-cache':
    case 'build-time-generator':
    case undefined:
      plainCacheKey = tryEncodePlainCacheKeyParts(cacheKeyParts)
      if (plainCacheKey !== null) {
        encodedCacheKeyParts = plainCacheKey.encoded
        deferredClientTempRefs = true
      } else {
        didAwaitInCache = true
        encodedCacheKeyParts = await encodeReply(cacheKeyParts, {
          temporaryReferences: (temporaryReferences ??=
            createClientTemporaryReferenceSet()),
          signal: hangingInputAbortSignal,
        })
      }
      break
    default:
      return workUnitStore satisfies never
  }

  // Probe path: we're running inside a pooled worker spawned by the dev
  // server to check whether a stalled cache fill would complete in an
  // isolated module scope. Skip the RDC / cache-handler / leader-election
  // machinery, call `generateCacheEntry` (same as a real cold fill), drain
  // the returned stream via `pendingCacheResult`, and apply the probe's own
  // timeout. The caller only cares whether the fill resolves; the result
  // value is discarded.
  //
  // Gated on `__NEXT_DEV_SERVER` so the entire branch — including its
  // `generateCacheEntry` call site and the threading of
  // `deadlockError` — drops out of the production runtime
  // bundle.
  if (process.env.__NEXT_DEV_SERVER && workStore.useCacheProbeMode) {
    // Both public and private caches probe via the same path. The worker
    // reconstructs real `headers` / `cookies` / `draftMode` from the
    // forwarded request snapshot, so private caches that legitimately read
    // those work in the probe just like in the real fill.
    const probeTimeoutMs = workStore.useCacheProbeMode.timeoutMs
    // The deadlock error never gets thrown from inside the worker: the
    // worker's outer store has `cacheSignal: undefined`, so
    // `generateCacheEntryImpl` skips the dev-request branch and the idle
    // probe is never set up.
    const result = await generateCacheEntry(
      workStore,
      cacheContext,
      clientReferenceManifest,
      encodedCacheKeyParts,
      plainCacheKey,
      fn,
      timeoutError,
      undefined
    )
    if (result.type !== 'cached') {
      // Unreachable in the probe: outer store is `'request'`-typed and direct
      // plain execution is disabled in probe mode.
      throw new InvariantError(
        `Unexpected \`${result.type}\` result in \`use cache\` probe mode.`
      )
    }
    let probeTimeoutTimer: ReturnType<typeof setTimeout> | undefined
    try {
      await Promise.race([
        result.pendingCacheResult,
        new Promise<never>((_, reject) => {
          probeTimeoutTimer = setTimeout(
            () => reject(getTimeoutError(timeoutError)),
            probeTimeoutMs
          )
        }),
      ])
    } finally {
      if (probeTimeoutTimer !== undefined) {
        clearTimeout(probeTimeoutTimer)
      }
    }
    return
  }

  const serializedCacheKey =
    typeof encodedCacheKeyParts === 'string'
      ? // Fast path for the simple case for simple inputs. We let the CacheHandler
        // Convert it to an ArrayBuffer if it wants to.
        encodedCacheKeyParts
      : ((didAwaitInCache = true), await encodeFormData(encodedCacheKeyParts))

  const rootParams = workUnitStore.rootParams
  const knownRootParamNames = knownRootParamsByFunctionId.get(id)

  // The coarse cache-handler key. With no root params read, it locates the
  // entry directly; otherwise it locates a redirect entry from which the
  // specific key (this key + root params, computed below) is derived. It's
  // scoped by runtime env var state and, for private caches in development
  // (persisted in the built-in in-memory handler), the request's cookies and
  // headers. Keys derived from it inherit that scoping.
  const cacheHandlerKeyBase =
    serializedCacheKey +
    (runtimeEnvVarStateHash ?? '') +
    (process.env.__NEXT_DEV_SERVER && cacheContext.kind === 'private'
      ? computePrivateCacheKeyRequestSuffix(
          cacheContext.outerWorkUnitStore.cookies,
          cacheContext.outerWorkUnitStore.headers
        )
      : '')
  // If we already know which root params this function reads, include them in
  // the cache handler key for a direct hit (skipping the redirect entry).
  // rootParams is undefined when nested inside unstable_cache.
  let cacheHandlerKey =
    knownRootParamNames && rootParams
      ? cacheHandlerKeyBase +
        computeRootParamsCacheKeySuffix(rootParams, knownRootParamNames)
      : cacheHandlerKeyBase

  let stream: undefined | ReadableStream = undefined

  // Set when a short-lived cache hit ends its cache read up front (dev only) so
  // the static-shell boundary doesn't count it as a phantom miss. Once set, the
  // cache signal read is balanced, so serving must use a plain stream and skip
  // any trailing cacheSignal.endRead() call.
  let cacheSignalReadEnded = false

  const resumeDataCache = getResumeDataCache(workUnitStore)

  const implicitTags = workUnitStore.implicitTags?.tags ?? []

  if (resumeDataCache) {
    // If this cache key was already determined to be dynamic during the
    // prospective prerender (e.g. because it accessed fallback params), we
    // return a hanging promise early to avoid trying to regenerate the entry,
    // which would be aborted anyway.
    let rdcEntry = resumeDataCache.cache.get(serializedCacheKey)
    if (
      rdcEntry === FALLBACK_PARAMS ||
      rdcEntry === RUNTIME_DATA ||
      rdcEntry === SESSION_DATA
    ) {
      switch (workUnitStore.type) {
        case 'prerender':
        case 'prerender-runtime': {
          let makeHangingPromise
          if (rdcEntry === FALLBACK_PARAMS) {
            makeHangingPromise = makeFallbackParamsHangingPromise
          } else if (rdcEntry === SESSION_DATA) {
            makeHangingPromise = makeSessionDataHangingPromise
          } else {
            makeHangingPromise = makeURLDataHangingPromise
          }
          return makeHangingPromise(
            workUnitStore.renderSignal,
            workStore.route,
            'dynamic "use cache"',
            workUnitStore
          )
        }
        case 'prerender-legacy':
        case 'request':
        case 'cache':
        case 'private-cache':
        case 'unstable-cache':
        case 'build-time-generator':
          break
        default:
          workUnitStore satisfies never
      }
      // Requests may receive the in-memory cache too. Unlike a prerender, they
      // can resolve these holes, so treat a marker as an ordinary cache miss.
      rdcEntry = undefined
    }

    const cacheSignal = getCacheSignal(workUnitStore)

    if (cacheSignal) {
      cacheSignal.beginRead()
    }
    if (rdcEntry !== undefined) {
      didAwaitInCache = true
      let rdcResult: CollectedCacheResult | undefined = await rdcEntry

      // Check if the RDC entry should be discarded due to recently revalidated
      // tags. When a server action calls updateTag(), the re-render should see
      // fresh data instead of stale RDC data.
      if (rdcResult !== undefined) {
        const { timestamp } = rdcResult.entry

        if (
          rdcResult.entry.tags.some((tag) =>
            isRevalidatedAfter(tag, timestamp, workStore, logPrefix)
          ) ||
          implicitTags.some((tag) =>
            isRevalidatedAfter(tag, timestamp, workStore, logPrefix)
          )
        ) {
          debug?.(
            logPrefix,
            'discarding RDC entry due to recently revalidated tags',
            serializedCacheKey
          )
          rdcResult = undefined
        }
      }

      if (rdcResult !== undefined) {
        if (
          rdcResult.entry.revalidate === 0 ||
          rdcResult.entry.expire < MIN_PRERENDERABLE_EXPIRE
        ) {
          // The nested-cache error only makes sense when a dynamic nested cache
          // actually shortened an outer cache that has no explicit `cacheLife`
          // (`dynamicNestedCacheError` is set), and only when the app's default
          // profile is itself prerenderable. If the default profile is already
          // dynamic (`revalidate: 0` or an `expire` under the prerenderable
          // minimum), every cache is omitted from prerenders by default, so
          // there is no silent degradation to warn about. A short life from the
          // default profile, or from a dev private cache's self-imposed
          // `revalidate: 0` (which never carries a nested error), therefore
          // stays a dynamic hole rather than erroring.
          const defaultCacheLife = workStore.cacheLifeProfiles.default
          const shouldReportNestedCacheError =
            rdcResult.dynamicNestedCacheError !== undefined &&
            defaultCacheLife.revalidate !== 0 &&
            defaultCacheLife.expire >= MIN_PRERENDERABLE_EXPIRE

          switch (workUnitStore.type) {
            case 'prerender':
              // In a Dynamic I/O prerender, if the cache entry has
              // revalidate: 0 or if the expire time is under 5 minutes,
              // then we consider this cache entry dynamic as it's not worth
              // generating static pages for such data. It's better to leave
              // a dynamic hole that can be filled in during the resume with
              // a potentially cached entry.
              if (rdcResult.entry.revalidate === 0) {
                if (
                  rdcResult.hasExplicitRevalidate === false &&
                  shouldReportNestedCacheError
                ) {
                  throw wrapAsInvalidDynamicUsageError(
                    workStore,
                    createNestedCacheZeroRevalidateError(
                      workStore.route,
                      rdcResult.dynamicNestedCacheError
                    )
                  )
                }
                debug?.(
                  logPrefix,
                  'omitting entry',
                  serializedCacheKey,
                  'from static shell due to revalidate: 0'
                )
              } else {
                if (
                  rdcResult.hasExplicitExpire === false &&
                  shouldReportNestedCacheError
                ) {
                  throw wrapAsInvalidDynamicUsageError(
                    workStore,
                    createNestedCacheShortExpireError(
                      workStore.route,
                      rdcResult.dynamicNestedCacheError
                    )
                  )
                }
                debug?.(
                  logPrefix,
                  'omitting entry',
                  serializedCacheKey,
                  'from static shell due to short expire value:',
                  rdcResult.entry.expire
                )
              }
              if (cacheSignal) {
                cacheSignal.endRead()
              }
              // The entry is only excluded from *static* prerenders — the
              // 'prerender-runtime' case below serves it.
              // TODO(app-shells): Does this handle the MIN_SHELL_STALE case below correctly?
              return makeSessionDataHangingPromise(
                workUnitStore.renderSignal,
                workStore.route,
                'dynamic "use cache"',
                workUnitStore
              )
            case 'prerender-runtime': {
              // In the final phase of a runtime prerender, we have to make
              // sure that APIs that would hang during a static prerender
              // are resolved with a delay, in the appropriate runtime stage.
              const stagedRendering = workUnitStore.stagedRendering
              if (stagedRendering) {
                await stagedRendering.waitForStage(
                  RENDER_STAGES_BY_DATA_KIND.sessionData
                )
              }
              break
            }
            case 'request': {
              if (isValidationRender(workUnitStore)) {
                // These throws force an explicit cache life decision on an
                // outer cache that a nested cache would otherwise silently
                // shorten (see `shouldReportNestedCacheError` above). Otherwise
                // the short-lived entry is deferred as a dynamic hole below.
                if (
                  rdcResult.entry.revalidate === 0 &&
                  rdcResult.hasExplicitRevalidate === false &&
                  shouldReportNestedCacheError
                ) {
                  throw wrapAsInvalidDynamicUsageError(
                    workStore,
                    createNestedCacheZeroRevalidateError(
                      workStore.route,
                      rdcResult.dynamicNestedCacheError
                    )
                  )
                }
                if (
                  rdcResult.entry.expire < MIN_PRERENDERABLE_EXPIRE &&
                  rdcResult.hasExplicitExpire === false &&
                  shouldReportNestedCacheError
                ) {
                  throw wrapAsInvalidDynamicUsageError(
                    workStore,
                    createNestedCacheShortExpireError(
                      workStore.route,
                      rdcResult.dynamicNestedCacheError
                    )
                  )
                }
                // A short-lived entry is a dynamic hole, excluded from the
                // static shell, so we end the cache signal read here (the
                // prerender case does the same) to avoid this cache hit being
                // considered a cache miss when checking for pending cache reads
                // at staged rendering task boundaries. The value is deferred to
                // the runtime stage.
                if (cacheSignal && !cacheSignalReadEnded) {
                  cacheSignal.endRead()
                  cacheSignalReadEnded = true
                }

                await makeDevtoolsIOAwarePromise(
                  undefined,
                  workUnitStore,
                  RENDER_STAGES_BY_DATA_KIND.sessionData
                )
              }
              break
            }
            case 'prerender-legacy':
            case 'cache':
            case 'private-cache':
            case 'unstable-cache':
            case 'build-time-generator':
              break
            default:
              workUnitStore satisfies never
          }
        }

        if (rdcResult.entry.stale < MIN_SHELL_STALE) {
          // The entry's stale time is short enough that it's excluded from
          // shells. If it's below `MIN_PREFETCHABLE_STALE`, it's not worth
          // prefetching at all and is excluded from prerenders entirely,
          // leaving a dynamic hole that can be filled during the navigation.
          // Otherwise, it's still included in prerenders and cached
          // navigations, but it must not be part of an App Shell, which may
          // be reused on the client for longer than the entry's stale time.
          // We delay the entry to resolve in the post-shell (link data)
          // stage, which excludes both its content and its stale time from
          // the shell.
          const isPrefetchable = rdcResult.entry.stale >= MIN_PREFETCHABLE_STALE
          switch (workUnitStore.type) {
            case 'prerender':
            case 'prerender-runtime': {
              const prerenderStore = workUnitStore
              if (!isPrefetchable) {
                debug?.(
                  logPrefix,
                  'omitting entry',
                  serializedCacheKey,
                  'from shell due to short stale value:',
                  rdcResult.entry.stale
                )
                if (cacheSignal) {
                  cacheSignal.endRead()
                }
                // An unprefetchable entry (stale < MIN_PREFETCHABLE_STALE) is
                // excluded from all prerenders.
                return makeDynamicHangingPromise(
                  prerenderStore.renderSignal,
                  workStore.route,
                  'dynamic "use cache"'
                )
              } else {
                // This entry is prefetchable, but exluded from shells.

                const stagedRendering = prerenderStore.stagedRendering
                if (stagedRendering === null) {
                  // Prospective prerender (no staging): do not delay, because if we didn't
                  // have this entry in the RDC already, we wouldn't delay it either.
                } else {
                  // Final prerender (with staging).
                  // This entry cannot be part of the shell, so we delay it to the prefetch.
                  let prefetchStage: AdvanceableRenderStage
                  if (prerenderStore.type === 'prerender') {
                    prefetchStage =
                      RENDER_STAGES_BY_DATA_KIND.staticUrlData.static
                  } else {
                    prefetchStage = RENDER_STAGES_BY_DATA_KIND.runtimeUrlData
                  }
                  if (
                    // If the prerender ends before the prefetch stage (because
                    // render that only produces an App Shell), this cache
                    // should be omitted entirely.
                    stagedRendering.finalStage !== null &&
                    stagedRendering.finalStage < prefetchStage
                  ) {
                    debug?.(
                      logPrefix,
                      'omitting entry',
                      serializedCacheKey,
                      'from shell due to short stale value:',
                      rdcResult.entry.stale
                    )
                    if (cacheSignal) {
                      cacheSignal.endRead()
                    }
                    // The entry was omitted only because this prerender ends
                    // before the prefetch stage. Neither static nor runtime
                    // app shells include it, so it does not count as a runtime
                    // data access.
                    return makePrefetchHangingPromise(
                      prerenderStore.renderSignal,
                      workStore.route,
                      'dynamic "use cache"'
                    )
                  } else {
                    debug?.(
                      logPrefix,
                      'delaying entry',
                      serializedCacheKey,
                      'until the prefetch stage due to short stale value:',
                      rdcResult.entry.stale
                    )
                    await stagedRendering.waitForStage(prefetchStage)
                  }
                }
              }

              break
            }
            case 'request': {
              if (isValidationRender(workUnitStore)) {
                // End the cache signal read (once, in case an earlier block
                // already did) so the delayed value isn't counted as a pending
                // read at a staged rendering boundary.
                if (cacheSignal && !cacheSignalReadEnded) {
                  cacheSignal.endRead()
                  cacheSignalReadEnded = true
                }
                let stage: AdvanceableRenderStage
                if (!isPrefetchable) {
                  // An unprefetchable entry is excluded from prerenders, so it
                  // resolves in the dynamic stage.
                  stage = RenderStage.Dynamic
                } else {
                  // If the entry would be be excluded from the shell, treat it as
                  // if it were static URL data.
                  // (Note that this is still correct without PPF or in static shell validation,
                  // where we don't use runtime shells and include static URL data)
                  trackIncompatibleShellContent(
                    workUnitStore,
                    '"use cache" excluded from app shells due to a short staletime'
                  )
                  stage =
                    RENDER_STAGES_BY_DATA_KIND.staticUrlData[
                      workUnitStore.needsRuntimeShell ? 'runtime' : 'static'
                    ]
                }
                debug?.(
                  logPrefix,
                  'delaying entry',
                  serializedCacheKey,
                  `until after the ${RenderStage[stage]} stage due to short stale value:`,
                  rdcResult.entry.stale
                )
                await makeDevtoolsIOAwarePromise(
                  undefined,
                  workUnitStore,
                  stage
                )
              }
              break
            }
            case 'prerender-legacy':
            case 'cache':
            case 'private-cache':
            case 'unstable-cache':
            case 'build-time-generator':
              break
            default:
              workUnitStore satisfies never
          }
        }
      }

      if (rdcResult !== undefined) {
        debug?.(logPrefix, 'Resume Data Cache entry found', serializedCacheKey)

        if (
          rdcResult.readRootParamNames &&
          rdcResult.readRootParamNames.size > 0
        ) {
          addKnownRootParamNames(id, rdcResult.readRootParamNames)
        }

        // We want to make sure we only propagate cache life & tags if the
        // entry was *not* omitted from the prerender. So we only do this
        // after the above early returns.
        propagateCacheEntryMetadata(cacheContext, {
          tags: rdcResult.entry.tags,
          revalidate: rdcResult.entry.revalidate,
          expire: rdcResult.entry.expire,
          stale: rdcResult.entry.stale,
          timestamp: rdcResult.entry.timestamp,
          hasExplicitRevalidate: rdcResult.hasExplicitRevalidate,
          hasExplicitExpire: rdcResult.hasExplicitExpire,
          readRootParamNames: rdcResult.readRootParamNames,
          dynamicNestedCacheError: rdcResult.dynamicNestedCacheError,
        })

        const [streamA, streamB] = rdcResult.entry.value.tee()
        rdcResult.entry.value = streamB

        if (cacheSignal && !cacheSignalReadEnded) {
          // When we have a cacheSignal we need to block on reading the cache
          // entry before ending the read.
          stream = createTrackedReadableStream(streamA, cacheSignal)
        } else {
          // The cache signal read was already ended for a short-lived deferral
          // (or there is no cacheSignal), so serve a plain stream.
          stream = streamA
        }
      } else {
        // Entry was discarded (e.g. due to recently revalidated tags)
        debug?.(
          logPrefix,
          'Resume Data Cache entry discarded',
          serializedCacheKey
        )

        if (cacheSignal) {
          cacheSignal.endRead()
        }
      }
    } else {
      debug?.(
        logPrefix,
        'Resume Data Cache entry not found',
        serializedCacheKey,
        `(${resumeDataCache.cache.size} entries)`
      )

      if (cacheSignal) {
        cacheSignal.endRead()
      }

      switch (workUnitStore.type) {
        case 'prerender':
          if (resumeDataCache?.mutable === false) {
            // We're prerendering a fallback shell whose Resume Data Cache is
            // the prefilled, read-only seed from a phase-1 prerender of a more-
            // specific sibling route. A miss here means the cache key depends
            // on a fallback param. We short-circuit to a dynamic hole (which
            // may produce an empty shell if there's no parent Suspense
            // boundary). Currently this also catches layouts and pages that
            // don't read params, which will be improved when we implement
            // NAR-136. Compared to the instrumentation-based params bailout we
            // also do here, this covers the case where params are transformed
            // with an async function before being passed into the "use cache"
            // function, which escapes the instrumentation.
            // The cache key depends on fallback params, which are URL data.
            return makeURLDataHangingPromise(
              workUnitStore.renderSignal,
              workStore.route,
              'dynamic "use cache"',
              workUnitStore
            )
          }
        // fallthrough
        case 'prerender-runtime':
          if (!cacheSignal) {
            // This is the final prerender (cacheSignal is null), which means
            // all caches should have been warmed during the prospective
            // prerender. A cache miss here indicates that the cache key is
            // non-deterministic (e.g. due to unstable array order in the
            // arguments). Known dynamic keys (e.g. from fallback params) are
            // already handled by the early return above. We return a hanging
            // promise so this becomes a dynamic hole rather than generating a
            // broken cache entry that gets aborted.
            console.warn(new UnexpectedCacheMissError(workStore.route))
            // This is an anomaly (non-deterministic cache key), so we can't
            // know whether a runtime prerender would resolve it.
            return makeUnknownRuntimeDataHangingPromise(
              workUnitStore.renderSignal,
              workStore.route,
              'dynamic "use cache"',
              workUnitStore
            )
          }
          break
        case 'prerender-legacy':
        case 'request':
        case 'cache':
        case 'private-cache':
        case 'unstable-cache':
        case 'build-time-generator':
          break
        default:
          workUnitStore satisfies never
      }
    }
  }

  // Intra-request deduplication: Within a single request, root params are
  // fixed, so the coarse key (serializedCacheKey) is sufficient. If another
  // invocation in this request is already handling the same cache entry
  // (including the cache handler lookup and generation), we join it instead of
  // doing redundant work. This also saves cache handler `get` calls which may
  // be HTTP round-trips for remote handlers.
  if (stream === undefined) {
    const pendingInvocation =
      workStore.pendingCacheInvocations?.get(serializedCacheKey)

    // A pending invocation is joined unconditionally: its fill is shared, so
    // every joiner receives whatever that fill produces. A completed one is a
    // stored entry instead, so it is only reused when the caller hasn't asked
    // to bypass caches, and only if nothing has invalidated it since.
    const completedInvocation =
      pendingInvocation === undefined &&
      !shouldForceRevalidate(workStore, workUnitStore)
        ? workStore.completedCacheInvocations?.get(serializedCacheKey)
        : undefined

    const joinedInvocation =
      pendingInvocation !== undefined
        ? pendingInvocation.join()
        : completedInvocation

    if (joinedInvocation) {
      const cacheSignal = getCacheSignal(workUnitStore)
      cacheSignal?.beginRead()

      debug?.(logPrefix, 'joining intra-request invocation', serializedCacheKey)
      didAwaitInCache = true
      const sharedCacheResult = await joinedInvocation

      if (sharedCacheResult.type === 'prerender-dynamic') {
        debug?.(
          logPrefix,
          'joined invocation is prerender-dynamic',
          serializedCacheKey
        )
        if (resumeDataCache?.mutable) {
          // A nested-cache leader has no RDC. This consumer must carry the
          // omission reason into the final prerender instead of leaving an
          // unexplained miss that loses the fallback's prefetch hint.
          resumeDataCache.cache.set(
            serializedCacheKey,
            sharedCacheResult.reason
          )
        }
        cacheSignal?.endRead()
        return sharedCacheResult.hangingPromise
      }

      // A completed entry may have been invalidated since it was produced, by
      // an `updateTag()` in a server action earlier in this request. The
      // implicit tags expiration is passed as 0 because it cannot apply to a
      // retained entry: it is memoized for the request, so re-checking it
      // against an unchanged entry timestamp only repeats the answer the leader
      // already got.
      const metadata =
        completedInvocation === undefined
          ? undefined
          : await sharedCacheResult.entry.pendingMetadata

      if (
        metadata !== undefined &&
        shouldDiscardCacheEntry(
          metadata,
          workStore,
          workUnitStore,
          implicitTags,
          0,
          logPrefix
        )
      ) {
        debug?.(
          logPrefix,
          'discarding completed invocation',
          serializedCacheKey
        )
        workStore.completedCacheInvocations?.delete(serializedCacheKey)

        // This can take the signal's count to zero. The leader path below opens
        // a read again synchronously, before it awaits anything, which is what
        // stops a prerender from concluding that every cache read has settled
        // while a fill is still about to start.
        cacheSignal?.endRead()
      } else {
        debug?.(
          logPrefix,
          'joined invocation resolved with cached entry',
          serializedCacheKey
        )

        stream = serveJoinedCacheEntry(
          sharedCacheResult.entry,
          serializedCacheKey,
          resumeDataCache,
          cacheContext,
          cacheSignal,
          logPrefix
        )
      }
    }
  }

  // Zero-allocation synchronous plain-JSON cache hit fast path for production
  // request renders backed by the built-in in-memory DefaultCacheHandler: when
  // no intra- or cross-request fill is pending and the handler returns a fresh
  // non-redirect plain hit synchronously, we return directly without awaiting
  // or allocating leader-election machinery (`ResolvableSharedCacheResult`,
  // `pendingCacheInvocations` map, Promises, or Web Streams).
  // When the synchronous probe returns a miss (`undefined`), we record
  // `syncMissAlreadyKnown` so the leader path immediately below skips repeating
  // the cross-request lookup, `refreshTags` check, and `getSync` call.
  let syncMissAlreadyKnown = false
  if (
    stream === undefined &&
    !process.env.__NEXT_DEV_SERVER &&
    !isPrivate &&
    isNonValidationRequestStore(workUnitStore) &&
    cacheHandler !== undefined &&
    !shouldForceRevalidate(workStore, workUnitStore) &&
    (workStore.isDraftMode ||
      !crossRequestPendingCacheInvocations.has(cacheHandlerKey))
  ) {
    const fastHandler = cacheHandler as DefaultCacheHandlerWithFastPath
    const getSync = fastHandler[DEFAULT_CACHE_GET_SYNC]
    const lazyRefreshTags = workStore.refreshTagsByCacheKind.get(kind)
    if (
      getSync !== undefined &&
      (!lazyRefreshTags || isResolvedLazyResult(lazyRefreshTags))
    ) {
      const syncResult = getSync(cacheHandlerKey)
      if (syncResult === undefined) {
        syncMissAlreadyKnown = true
      } else if (syncResult !== DEFAULT_CACHE_PENDING_SET) {
        const hitEntry = syncResult.entry
        let isRedirectEntry = false
        if (rootParams && hitEntry.tags.length > 0) {
          for (let i = 0; i < hitEntry.tags.length; i++) {
            if (hitEntry.tags[i].startsWith(NEXT_CACHE_ROOT_PARAM_TAG_ID)) {
              isRedirectEntry = true
              break
            }
          }
        }
        if (!isRedirectEntry) {
          let implicitTagsExpiration = 0
          let hasSyncExpiration = true
          if (workUnitStore.implicitTags) {
            const getExpirationSync =
              fastHandler[DEFAULT_CACHE_GET_EXPIRATION_SYNC]
            if (getExpirationSync !== undefined) {
              const exp = getExpirationSync(workUnitStore.implicitTags.tags)
              if (exp < Infinity) {
                implicitTagsExpiration = exp
              }
            } else {
              const lazyExpiration =
                workUnitStore.implicitTags.expirationsByCacheKind.get(kind)
              if (lazyExpiration) {
                if (isResolvedLazyResult(lazyExpiration)) {
                  if (lazyExpiration.value < Infinity) {
                    implicitTagsExpiration = lazyExpiration.value
                  }
                } else {
                  hasSyncExpiration = false
                }
              }
            }
          }
          if (
            hasSyncExpiration &&
            !shouldDiscardCacheEntry(
              hitEntry,
              workStore,
              workUnitStore,
              implicitTags,
              implicitTagsExpiration,
              logPrefix
            )
          ) {
            const currentTime = performance.timeOrigin + performance.now()
            if (
              currentTime <= hitEntry.timestamp + hitEntry.expire * 1000 &&
              currentTime <= hitEntry.timestamp + hitEntry.revalidate * 1000
            ) {
              const decodedPlainHit = tryDecodePlainFlightBuffer(
                syncResult.rawBuffer
              )
              if (decodedPlainHit !== null) {
                const entryMetadata: CacheResultMetadata = {
                  tags: hitEntry.tags,
                  revalidate: hitEntry.revalidate,
                  expire: hitEntry.expire,
                  stale: hitEntry.stale,
                  timestamp: hitEntry.timestamp,
                  readRootParamNames: knownRootParamsByFunctionId.get(id),
                  hasExplicitRevalidate: undefined,
                  hasExplicitExpire: undefined,
                  dynamicNestedCacheError: undefined,
                }
                maybePropagateCacheEntryMetadata(cacheContext, entryMetadata)
                if (resumeDataCache?.mutable) {
                  const rawHitBuf = syncResult.rawBuffer
                  resumeDataCache.cache.set(
                    serializedCacheKey,
                    Promise.resolve({
                      entry: createLazyBufferCacheEntry(
                        hitEntry,
                        () => rawHitBuf
                      ),
                      hasExplicitRevalidate: undefined,
                      hasExplicitExpire: undefined,
                      readRootParamNames: entryMetadata.readRootParamNames,
                      dynamicNestedCacheError: undefined,
                    })
                  )
                }
                return decodedPlainHit.value
              }
            }
          }
        }
      }
    }
  }

  // Leader path: no pending intra-request invocation found. Check for a
  // cross-request pending invocation, or become the leader for both.
  if (stream === undefined) {
    const resolvableSharedCacheResult = new ResolvableSharedCacheResult()

    debug?.(
      logPrefix,
      'registering as intra-request invocation leader',
      serializedCacheKey
    )
    const intraRequestPendingCacheInvocations =
      (workStore.pendingCacheInvocations ??= new Map<
        string,
        PendingCacheInvocation
      >())

    // Retain the completed entry for the rest of the request where a later
    // invocation would otherwise repeat real work: private caches have no cache
    // handler to fall back on in production, and a platform- or config-supplied
    // handler may be remote, so a second `get` can be a round trip. A built-in
    // handler read is a map lookup, so retaining its entries would hold a
    // forked stream buffer for nothing.
    const completedCacheInvocations =
      isPrivate || !isBuiltInCacheHandler(kind)
        ? (workStore.completedCacheInvocations ??= new Map<
            string,
            Promise<SharedCacheResult>
          >())
        : undefined

    resolvableSharedCacheResult.registerIntra(
      intraRequestPendingCacheInvocations,
      serializedCacheKey,
      completedCacheInvocations
    )

    // Cross-request deduplication lets concurrent requests for the same key
    // share a single fill. Private caches are skipped in production, where they
    // hold request-specific data that must not be shared across requests. In
    // development they're persisted and keyed by the request's cookies and
    // headers, so concurrent requests with identical request data should share
    // a fill too; that request-scoped `cacheHandlerKey` keeps requests with
    // different cookies or headers in separate entries.
    //
    // Draft mode requests are skipped as well, in both directions. A fill that
    // runs with draft mode enabled can contain unpublished content, so it must
    // not be registered for other requests to join. And a draft mode request
    // must not join a pending public fill, because it would be served the
    // published content instead of the draft.
    const skipCrossRequestDedupe =
      (isPrivate && !process.env.__NEXT_DEV_SERVER) || workStore.isDraftMode

    try {
      // The loop handles cross-request root param mismatches: when a
      // cross-request joiner discovers that the leader's root params differ
      // from its own, it retries with a recomputed cacheHandlerKey. The loop
      // exits when stream is assigned (cross-request joiner match or leader
      // path) or via early return (prerender-dynamic).
      while (stream === undefined) {
        const crossRequestPendingCacheInvocation =
          skipCrossRequestDedupe || syncMissAlreadyKnown
            ? undefined
            : crossRequestPendingCacheInvocations.get(cacheHandlerKey)

        if (crossRequestPendingCacheInvocation) {
          const cacheSignal = getCacheSignal(workUnitStore)
          cacheSignal?.beginRead()

          debug?.(
            logPrefix,
            'joining pending cross-request invocation',
            cacheHandlerKey
          )
          didAwaitInCache = true
          const sharedCacheResult =
            await crossRequestPendingCacheInvocation.join()

          if (sharedCacheResult.type === 'cached') {
            // Verify root params before forking the stream. The shared
            // invocation must complete first, including collection and write
            // settlement. A changed key retries the handler lookup, which must
            // not run before the write settles.
            const metadata = await sharedCacheResult.entry.pendingCompletion

            // Ensure known root param names are up-to-date before verifying the
            // key, since the leader's save path may not have updated them yet
            // at this point.
            if (metadata.readRootParamNames) {
              addKnownRootParamNames(id, metadata.readRootParamNames)
            }

            const updatedRootParamNames = knownRootParamsByFunctionId.get(id)
            // Throw when the fill read root params and the joiner has none. A
            // joiner without root params is nested in `unstable_cache`. The
            // mismatch retry below requires the joiner's root params, so it
            // cannot separate this joiner from a leader with different values.
            // A fork would serve the leader's root-param-specific entry, and
            // `unstable_cache` would persist it under a key that has no root
            // params.
            if (
              updatedRootParamNames &&
              updatedRootParamNames.size > 0 &&
              !rootParams
            ) {
              cacheSignal?.endRead()
              throw createRootParamsUnavailableError(
                workStore.route,
                updatedRootParamNames
              )
            }
            if (updatedRootParamNames && rootParams) {
              const newCacheHandlerKey =
                cacheHandlerKeyBase +
                computeRootParamsCacheKeySuffix(
                  rootParams,
                  updatedRootParamNames
                )

              if (newCacheHandlerKey !== cacheHandlerKey) {
                debug?.(
                  logPrefix,
                  'cross-request root param mismatch, retrying',
                  cacheHandlerKey,
                  '→',
                  newCacheHandlerKey
                )
                cacheSignal?.endRead()
                cacheHandlerKey = newCacheHandlerKey
                continue // stream is not used → retry with new key
              }
            }

            // Key matches — safe to fork.
            debug?.(
              logPrefix,
              'cross-request invocation matched, forking result',
              cacheHandlerKey
            )
            cacheSignal?.endRead()
            stream = sharedCacheResult.entry.fork()
            maybePropagateCacheEntryMetadata(cacheContext, metadata)

            // The cross-request leader belongs to a different request with its
            // own RDC. Save to this request's RDC so its final prerender can
            // resume from the entry.
            saveSharedCacheEntryToResumeDataCache(
              serializedCacheKey,
              sharedCacheResult.entry,
              resumeDataCache,
              logPrefix
            )

            // Resolve for intra-request joiners in this request. They get
            // a fork from the same SharedCacheEntry.
            resolvableSharedCacheResult.resolve(sharedCacheResult)
            break
          } else {
            // prerender-dynamic — same root param check before hanging
            const updatedRootParamNames = knownRootParamsByFunctionId.get(id)
            // Same missing-root-params guard as the fork path above.
            if (
              updatedRootParamNames &&
              updatedRootParamNames.size > 0 &&
              !rootParams
            ) {
              cacheSignal?.endRead()
              throw createRootParamsUnavailableError(
                workStore.route,
                updatedRootParamNames
              )
            }
            if (updatedRootParamNames && rootParams) {
              const newCacheHandlerKey =
                cacheHandlerKeyBase +
                computeRootParamsCacheKeySuffix(
                  rootParams,
                  updatedRootParamNames
                )

              if (newCacheHandlerKey !== cacheHandlerKey) {
                debug?.(
                  logPrefix,
                  'cross-request root param mismatch, retrying',
                  cacheHandlerKey,
                  '→',
                  newCacheHandlerKey
                )
                cacheSignal?.endRead()
                cacheHandlerKey = newCacheHandlerKey
                continue
              }
            }

            debug?.(
              logPrefix,
              'cross-request invocation is prerender-dynamic',
              cacheHandlerKey
            )
            if (resumeDataCache?.mutable) {
              resumeDataCache.cache.set(
                serializedCacheKey,
                sharedCacheResult.reason
              )
            }
            cacheSignal?.endRead()
            resolvableSharedCacheResult.resolve(sharedCacheResult)
            return sharedCacheResult.hangingPromise
          }
        }

        // No pending cross-request invocation — become the leader.
        if (!skipCrossRequestDedupe) {
          debug?.(
            logPrefix,
            'registering as cross-request invocation leader',
            cacheHandlerKey
          )
          resolvableSharedCacheResult.registerCross(
            crossRequestPendingCacheInvocations,
            cacheHandlerKey
          )
        }

        const cacheSignal = getCacheSignal(workUnitStore)
        if (cacheSignal) {
          // Either the cache handler or the generation can be using I/O at this
          // point. We need to track when they start and when they complete.
          cacheSignal.beginRead()
        }

        let entry: CacheEntry | undefined
        let syncHitRawBuffer: Buffer | undefined
        let observedRevalidation: Promise<void> | undefined

        if (syncMissAlreadyKnown) {
          // The synchronous probe above already verified no pending
          // refreshTags and returned a cache miss with no intervening awaits.
          syncMissAlreadyKnown = false
        } else {
          const lazyRefreshTags = workStore.refreshTagsByCacheKind.get(kind)

          if (lazyRefreshTags && !isResolvedLazyResult(lazyRefreshTags)) {
            didAwaitInCache = true
            await lazyRefreshTags
          }

          // We ignore existing cache entries when force revalidating.
          if (
            cacheHandler &&
            !shouldForceRevalidate(workStore, workUnitStore)
          ) {
            // Record an existing revalidation before `get()` so a stale result
            // does not start another revalidation. The existing revalidation may
            // finish and remove its map entry before the lookup returns.
            observedRevalidation = backgroundRevalidations.get(cacheHandlerKey)
            const getSync = (cacheHandler as DefaultCacheHandlerWithFastPath)[
              DEFAULT_CACHE_GET_SYNC
            ]
            if (getSync !== undefined) {
              const syncResult = getSync(cacheHandlerKey)
              if (syncResult === DEFAULT_CACHE_PENDING_SET) {
                didAwaitInCache = true
                entry = await cacheHandler.get(cacheHandlerKey, implicitTags)
              } else if (syncResult !== undefined) {
                syncHitRawBuffer = syncResult.rawBuffer
                entry = createLazyBufferCacheEntry(
                  syncResult.entry,
                  () => syncResult.rawBuffer
                )
              }
            } else {
              didAwaitInCache = true
              entry = await cacheHandler.get(cacheHandlerKey, implicitTags)
            }

            // Check if this is a redirect entry (coarse key → specific key).
            // Redirect entries have private tags encoding the root param names
            // (one tag per param name, prefixed with _N_RP_).
            if (entry && rootParams && entry.tags.length > 0) {
              let paramNames: Set<string> | undefined
              for (const tag of entry.tags) {
                if (tag.startsWith(NEXT_CACHE_ROOT_PARAM_TAG_ID)) {
                  ;(paramNames ??= new Set()).add(
                    tag.slice(NEXT_CACHE_ROOT_PARAM_TAG_ID.length)
                  )
                }
              }
              if (paramNames !== undefined) {
                addKnownRootParamNames(id, paramNames)
                cacheHandlerKey =
                  cacheHandlerKeyBase +
                  computeRootParamsCacheKeySuffix(rootParams, paramNames)
                observedRevalidation =
                  backgroundRevalidations.get(cacheHandlerKey)
                syncHitRawBuffer = undefined
                didAwaitInCache = true
                entry = await cacheHandler.get(cacheHandlerKey, implicitTags)
              }
            }
          }
        }

        if (entry) {
          let implicitTagsExpiration = 0

          if (workUnitStore.implicitTags) {
            const getExpirationSync = (
              cacheHandler as DefaultCacheHandlerWithFastPath | undefined
            )?.[DEFAULT_CACHE_GET_EXPIRATION_SYNC]
            if (getExpirationSync !== undefined) {
              const expiration = getExpirationSync(
                workUnitStore.implicitTags.tags
              )
              if (expiration < Infinity) {
                implicitTagsExpiration = expiration
              }
            } else {
              const lazyExpiration =
                workUnitStore.implicitTags.expirationsByCacheKind.get(kind)

              if (lazyExpiration) {
                const expiration = isResolvedLazyResult(lazyExpiration)
                  ? lazyExpiration.value
                  : ((didAwaitInCache = true), await lazyExpiration)

                // If a cache handler returns an expiration time of Infinity, it
                // signals to Next.js that it handles checking cache entries for
                // staleness based on the expiration of the implicit tags passed
                // into the `get` method. In this case, we keep the default of 0,
                // which means that the implicit tags are not considered expired.
                if (expiration < Infinity) {
                  implicitTagsExpiration = expiration
                }
              }
            }
          }

          if (
            shouldDiscardCacheEntry(
              entry,
              workStore,
              workUnitStore,
              implicitTags,
              implicitTagsExpiration,
              logPrefix
            )
          ) {
            debug?.(logPrefix, 'discarding expired entry', cacheHandlerKey)
            entry = undefined
          }
        }

        const currentTime =
          entry !== undefined ? performance.timeOrigin + performance.now() : 0
        if (
          entry !== undefined &&
          (entry.revalidate === 0 || entry.expire < MIN_PRERENDERABLE_EXPIRE)
        ) {
          switch (workUnitStore.type) {
            case 'prerender':
              // In a Dynamic I/O prerender, if the cache entry has revalidate:
              // 0 or if the expire time is under 5 minutes, then we consider
              // this cache entry dynamic as it's not worth generating static
              // pages for such data. It's better to leave a dynamic hole that
              // can be filled in during the resume with a potentially cached
              // entry.
              if (entry.revalidate === 0) {
                debug?.(
                  logPrefix,
                  'omitting entry',
                  cacheHandlerKey,
                  'from static shell due to revalidate: 0'
                )
              } else {
                debug?.(
                  logPrefix,
                  'omitting entry',
                  cacheHandlerKey,
                  'from static shell due to short expire value:',
                  entry.expire
                )
              }
              if (cacheSignal) {
                cacheSignal.endRead()
              }

              // The entry is only excluded from *static* prerenders. A runtime
              // shell or prefetch would include this content.
              // TODO(app-shells): Does this handle the MIN_SHELL_STALE case below correctly?
              const hangingPromise = makeSessionDataHangingPromise<never>(
                workUnitStore.renderSignal,
                workStore.route,
                'dynamic "use cache"',
                workUnitStore
              )
              debug?.(
                logPrefix,
                'leader resolved as prerender-dynamic',
                cacheHandlerKey
              )
              resolvableSharedCacheResult.resolve({
                type: 'prerender-dynamic',
                reason: SESSION_DATA,
                hangingPromise,
              })
              return hangingPromise
            case 'request': {
              if (isValidationRender(workUnitStore)) {
                // A short-lived entry is a dynamic hole, excluded from the
                // static shell, so we end the cache signal read here (the
                // prerender case does the same) to avoid this cache hit being
                // considered a cache miss when checking for pending cache reads
                // at staged rendering task boundaries. The value is deferred to
                // the runtime stage.
                if (cacheSignal && !cacheSignalReadEnded) {
                  cacheSignal.endRead()
                  cacheSignalReadEnded = true
                }
                const stage = RENDER_STAGES_BY_DATA_KIND.sessionData
                debug?.(
                  logPrefix,
                  'delaying entry',
                  serializedCacheKey,
                  `until after the ${RenderStage[stage]} stage due to short expire value:`,
                  entry.expire
                )
                await makeDevtoolsIOAwarePromise(
                  undefined,
                  workUnitStore,
                  RENDER_STAGES_BY_DATA_KIND.sessionData
                )
              }
              break
            }
            case 'prerender-runtime':
            case 'prerender-legacy':
            case 'cache':
            case 'private-cache':
            case 'unstable-cache':
            case 'build-time-generator':
              break
            default:
              workUnitStore satisfies never
          }
        }

        if (entry !== undefined && entry.stale < MIN_SHELL_STALE) {
          const isPrefetchable = entry.stale >= MIN_PREFETCHABLE_STALE
          switch (workUnitStore.type) {
            case 'request': {
              // Same as the resume data cache read path: the entry's stale
              // time is short enough that it's excluded from shells, or, if
              // it's below `MIN_PREFETCHABLE_STALE`, from prerenders
              // entirely.
              if (isValidationRender(workUnitStore)) {
                // End the cache signal read (once, in case the expire block
                // above already did) so the delayed value isn't counted as a
                // pending read at a staged rendering boundary.
                if (cacheSignal && !cacheSignalReadEnded) {
                  cacheSignal.endRead()
                  cacheSignalReadEnded = true
                }
                let stage: AdvanceableRenderStage
                if (!isPrefetchable) {
                  // An unprefetchable entry is excluded from prerenders, so it
                  // resolves in the dynamic stage.
                  stage = RenderStage.Dynamic
                } else {
                  // If the entry would be be excluded from the shell, treat it as
                  // if it were static URL data.
                  // (Note that this is still correct without PPF or in static shell validation,
                  // where we don't use runtime shells and include static URL data)
                  trackIncompatibleShellContent(
                    workUnitStore,
                    '"use cache" excluded from app shells due to a short staletime'
                  )
                  stage =
                    RENDER_STAGES_BY_DATA_KIND.staticUrlData[
                      workUnitStore.needsRuntimeShell ? 'runtime' : 'static'
                    ]
                }
                debug?.(
                  logPrefix,
                  'delaying entry',
                  serializedCacheKey,
                  `until after the ${RenderStage[stage]} stage due to short stale value:`,
                  entry.stale
                )
                await makeDevtoolsIOAwarePromise(
                  undefined,
                  workUnitStore,
                  stage
                )
              }
              break
            }
            case 'prerender':
            case 'prerender-runtime':
            case 'prerender-legacy':
            case 'cache':
            case 'private-cache':
            case 'unstable-cache':
            case 'build-time-generator':
              // A handler read in a prerender context is a cache-filling read.
              // The stale exclusions for those are applied when the RDC is
              // read in the final prerender, so there's nothing to do here.
              break
            default:
              workUnitStore satisfies never
          }
        }

        if (
          entry === undefined ||
          // In dev, the built-in default handler retains a short-`expire` entry
          // for at least `MIN_PRERENDERABLE_EXPIRE`, both when used directly
          // and when fronting a custom cache handler. Apply that same minimum
          // here so the retained entry is served and re-warmed in the
          // background (below), rather than blocking to regenerate it on every
          // read. The entry's real `expire` is untouched, so staging still
          // treats it as dynamic.
          currentTime >
            entry.timestamp +
              (process.env.__NEXT_DEV_SERVER
                ? Math.max(entry.expire, MIN_PRERENDERABLE_EXPIRE)
                : entry.expire) *
                1000 ||
          (willConsumerServerCache(workUnitStore) &&
            currentTime > entry.timestamp + entry.revalidate * 1000)
        ) {
          // Miss. Generate a new result.

          // If the cache entry is stale and its consumer will persist the
          // result in a server cache, don't persist the stale entry into a new
          // cache. We're not time constrained here, so regenerate it now.

          // We need to run this inside a clean AsyncLocalStorage snapshot so
          // that the cache generation cannot read anything from the context
          // we're currently executing which might include request specific
          // things like cookies() inside a React.cache().
          // Note: It is important that we await at least once before this
          // because it lets us pop out of any stack specific contexts as well -
          // aka "Sync" Local Storage.

          if (entry) {
            if (currentTime > entry.timestamp + entry.expire * 1000) {
              debug?.(logPrefix, 'entry is expired', cacheHandlerKey)
            }

            if (
              willConsumerServerCache(workUnitStore) &&
              currentTime > entry.timestamp + entry.revalidate * 1000
            ) {
              debug?.(
                logPrefix,
                'foreground revalidation, entry is stale',
                cacheHandlerKey
              )
            }
          }

          if (cacheSignal && cacheSignalReadEnded) {
            // A short-lived deferral above (a `revalidate` of zero or a short
            // expire, or a short stale time) already ended this read. We're now
            // regenerating the entry rather than serving it, and the generation
            // ends the read again once its entry is collected. Re-begin the
            // read here so the trailing `endRead` stays balanced instead of
            // over-decrementing the cache signal.
            cacheSignal.beginRead()
            cacheSignalReadEnded = false
          }

          const allowDirectPlainValue =
            !process.env.__NEXT_DEV_SERVER &&
            !isPageOrLayoutSegmentFunction &&
            isNonValidationRequestStore(workUnitStore) &&
            !nonPlainCacheFunctionIds.has(id) &&
            !hasActiveReactTaints() &&
            ensureDirectCacheScopeDispatcher()

          let preClonedPlainArgs: PreClonedPlainArgs | undefined
          // Ensure at least one microtask yield before `runInCleanSnapshot`
          // so any synchronous stack-bound context is popped cleanly. When no
          // await has occurred since `tryEncodePlainCacheKeyParts` validated
          // `args`, snapshot-clone `args` and collect its object references
          // synchronously before yielding to avoid `JSON.parse` + a second walk.
          if (!didAwaitInCache) {
            if (allowDirectPlainValue && plainCacheKey !== null) {
              const clonedArgs = cloneValidatedPlainArgsWithRefs(args)
              preClonedPlainArgs = {
                args: clonedArgs.args,
                objectRefs: clonedArgs.objectRefs,
                implementationPart,
              }
            }
            await undefined
          }

          const result = await generateCacheEntry(
            workStore,
            cacheContext,
            clientReferenceManifest,
            encodedCacheKeyParts,
            plainCacheKey,
            fn,
            timeoutError,
            deadlockError,
            allowDirectPlainValue,
            preClonedPlainArgs
          )

          if (result.type === 'prerender-dynamic') {
            debug?.(
              logPrefix,
              'leader resolved as prerender-dynamic (generation)',
              cacheHandlerKey
            )
            if (resumeDataCache?.mutable) {
              resumeDataCache.cache.set(serializedCacheKey, result.reason)
            }
            resolvableSharedCacheResult.resolve(result)
            return result.hangingPromise
          }

          if (result.type === 'cached-plain') {
            const { cloned, metadata, readRootParamNames } = result
            let encodedBuffer: Buffer | undefined
            const getEncodedBuffer = (): Buffer => {
              return (encodedBuffer ??= Buffer.from(
                encodePlainFlightRow(cloned.value, cloned.needsFlightEscape),
                'utf8'
              ))
            }

            const makeCollectedPlainResult = (): CollectedCacheResult => ({
              entry: createLazyBufferCacheEntry(
                {
                  timestamp: metadata.timestamp,
                  revalidate: metadata.revalidate,
                  expire: metadata.expire,
                  stale: metadata.stale,
                  tags: metadata.tags,
                },
                getEncodedBuffer
              ),
              hasExplicitRevalidate: metadata.hasExplicitRevalidate ?? false,
              hasExplicitExpire: metadata.hasExplicitExpire ?? false,
              readRootParamNames,
              dynamicNestedCacheError: metadata.dynamicNestedCacheError,
            })

            let pendingWrite: Promise<void> | undefined
            if (!workStore.isDraftMode) {
              if (resumeDataCache?.mutable) {
                resumeDataCache.cache.set(
                  serializedCacheKey,
                  Promise.resolve(makeCollectedPlainResult())
                )
              }

              if (cacheHandler) {
                const setDirectBuffer = (
                  cacheHandler as DefaultCacheHandlerWithFastPath
                )[DEFAULT_CACHE_SET_BUFFER]
                const hasRootParams =
                  readRootParamNames.size > 0 && rootParams !== undefined
                if (
                  isBuiltInCacheHandler(kind) &&
                  metadata.expire === 0 &&
                  !hasRootParams
                ) {
                  // DefaultCacheHandler skips storing `expire: 0` entries in
                  // production; avoid encoding or scheduling a no-op write.
                } else if (setDirectBuffer !== undefined && !hasRootParams) {
                  setDirectBuffer(
                    cacheHandlerKey,
                    {
                      timestamp: metadata.timestamp,
                      revalidate: metadata.revalidate,
                      expire: metadata.expire,
                      stale: metadata.stale,
                      tags: metadata.tags,
                    },
                    getEncodedBuffer()
                  )
                } else {
                  pendingWrite = saveToCacheHandler(
                    cacheHandler,
                    id,
                    cacheHandlerKeyBase,
                    Promise.resolve(makeCollectedPlainResult()),
                    rootParams
                  )
                  workStore.pendingRevalidateWrites ??= []
                  workStore.pendingRevalidateWrites.push(pendingWrite)
                }
              }
            }

            if (
              !resolvableSharedCacheResult.hasJoiners &&
              completedCacheInvocations === undefined
            ) {
              resolvableSharedCacheResult.cleanup()
            } else {
              const bufferedStream = new BufferedStream()
              bufferedStream.push(getEncodedBuffer())
              bufferedStream.close()
              const sharedCacheEntry = SharedCacheEntry.fromBufferedStream(
                bufferedStream,
                Promise.resolve(metadata),
                pendingWrite
              )
              resolvableSharedCacheResult.resolve({
                type: 'cached',
                entry: sharedCacheEntry,
              })
            }

            return cloned.value
          }

          const { bufferedStream, pendingCacheResult } = result

          // `collectResult` propagates metadata before `pendingCacheResult`
          // fulfills.
          trackNestedCacheMetadata(cacheContext, pendingCacheResult)

          let pendingWrite: Promise<void> | undefined

          // When draft mode is enabled, we must not save the cache entry.
          if (!workStore.isDraftMode) {
            const savedCacheResult = saveToResumeDataCache(
              resumeDataCache,
              serializedCacheKey,
              pendingCacheResult,
              logPrefix
            )

            if (cacheHandler) {
              pendingWrite = saveToCacheHandler(
                cacheHandler,
                id,
                cacheHandlerKeyBase,
                savedCacheResult,
                rootParams
              )
              workStore.pendingRevalidateWrites ??= []
              workStore.pendingRevalidateWrites.push(pendingWrite)
            }
          }

          debug?.(
            logPrefix,
            'leader resolved with generated entry',
            cacheHandlerKey
          )

          const pendingMetadata: Promise<CacheResultMetadata> =
            pendingCacheResult.then((collected) => ({
              tags: collected.entry.tags,
              revalidate: collected.entry.revalidate,
              expire: collected.entry.expire,
              stale: collected.entry.stale,
              timestamp: collected.entry.timestamp,
              hasExplicitRevalidate: collected.hasExplicitRevalidate,
              hasExplicitExpire: collected.hasExplicitExpire,
              readRootParamNames: collected.readRootParamNames,
              dynamicNestedCacheError: collected.dynamicNestedCacheError,
            }))

          const sharedCacheEntry = SharedCacheEntry.fromBufferedStream(
            bufferedStream,
            pendingMetadata,
            pendingWrite
          )
          stream = sharedCacheEntry.fork()
          if (process.env.NODE_ENV === 'development') {
            // Name the stream for React DevTools.
            // @ts-expect-error
            stream.name = 'use cache'
          }
          resolvableSharedCacheResult.resolve({
            type: 'cached',
            entry: sharedCacheEntry,
          })
        } else {
          const entryMetadata: CacheResultMetadata = {
            tags: entry.tags,
            revalidate: entry.revalidate,
            expire: entry.expire,
            stale: entry.stale,
            timestamp: entry.timestamp,
            readRootParamNames: knownRootParamsByFunctionId.get(id),
            // For pre-existing entries from cache handlers we don't know
            // whether they had explicit cache life values or not. But we only
            // need this information during prerendering when we produce new
            // entries, where the cache life of an inner cache may be propagated
            // to the outer one. In that case we use the RDC. So it's safe to
            // set this to undefined here.
            hasExplicitRevalidate: undefined,
            hasExplicitExpire: undefined,
            // The same applies to the dynamic nested cache error.
            dynamicNestedCacheError: undefined,
          }

          maybePropagateCacheEntryMetadata(cacheContext, entryMetadata)

          // Fast path for uncontended in-memory plain-JSON cache hits in
          // production: decode directly from the cached Flight buffer without
          // wrapping in a Web ReadableStream or running createFromReadableStream.
          if (
            syncHitRawBuffer !== undefined &&
            !process.env.__NEXT_DEV_SERVER &&
            isNonValidationRequestStore(workUnitStore) &&
            !resolvableSharedCacheResult.hasJoiners &&
            completedCacheInvocations === undefined &&
            currentTime <= entry.timestamp + entry.revalidate * 1000
          ) {
            const decodedPlainHit = tryDecodePlainFlightBuffer(syncHitRawBuffer)
            if (decodedPlainHit !== null) {
              if (resumeDataCache?.mutable) {
                const rawHitBuf = syncHitRawBuffer
                resumeDataCache.cache.set(
                  serializedCacheKey,
                  Promise.resolve({
                    entry: createLazyBufferCacheEntry(
                      {
                        timestamp: entry.timestamp,
                        revalidate: entry.revalidate,
                        expire: entry.expire,
                        stale: entry.stale,
                        tags: entry.tags,
                      },
                      () => rawHitBuf
                    ),
                    hasExplicitRevalidate: entryMetadata.hasExplicitRevalidate,
                    hasExplicitExpire: entryMetadata.hasExplicitExpire,
                    readRootParamNames: entryMetadata.readRootParamNames,
                    dynamicNestedCacheError:
                      entryMetadata.dynamicNestedCacheError,
                  })
                )
              }
              if (!cacheSignalReadEnded) {
                cacheSignal?.endRead()
              }
              resolvableSharedCacheResult.cleanup()
              return decodedPlainHit.value
            }
          }

          // We want to return this stream, even if it's stale.
          stream = entry.value

          // If we have a mutable resume data cache, we need to clone the entry
          // and add it to the resume data cache.
          if (resumeDataCache?.mutable) {
            const [entryLeft, entryRight] = cloneCacheEntry(entry)
            if (cacheSignal && !cacheSignalReadEnded) {
              stream = createTrackedReadableStream(entryLeft.value, cacheSignal)
            } else {
              // The read was already ended for a short-lived deferral (or there
              // is no cacheSignal), so serve a plain stream.
              stream = entryLeft.value
            }

            // The RDC is per-page and root params are fixed within a page, so
            // we always use the coarse key (without root param suffix).
            resumeDataCache.cache.set(
              serializedCacheKey,
              Promise.resolve({
                entry: entryRight,
                hasExplicitRevalidate: entryMetadata.hasExplicitRevalidate,
                hasExplicitExpire: entryMetadata.hasExplicitExpire,
                readRootParamNames: entryMetadata.readRootParamNames,
                dynamicNestedCacheError: entryMetadata.dynamicNestedCacheError,
              })
            )
          } else if (!cacheSignalReadEnded) {
            // If we're not regenerating we need to signal that we've finished
            // putting the entry into the cache scope at this point. Otherwise
            // we do that inside generateCacheEntry. (Skipped when the read was
            // already ended for a short-lived deferral.)
            cacheSignal?.endRead()
          }

          debug?.(
            logPrefix,
            'leader resolved with cache handler hit',
            cacheHandlerKey
          )

          if (
            !resolvableSharedCacheResult.hasJoiners &&
            completedCacheInvocations === undefined
          ) {
            // No concurrent caller joined this hit and the entry isn't retained
            // in `completedCacheInvocations` (built-in handler). Remove from
            // pending maps synchronously so no later caller can join it, and
            // consume `stream` directly without `SharedCacheEntry` / `tee()`.
            resolvableSharedCacheResult.cleanup()
          } else {
            const sharedCacheEntry = SharedCacheEntry.fromStream(
              stream,
              Promise.resolve(entryMetadata),
              undefined
            )
            stream = sharedCacheEntry.fork()
            resolvableSharedCacheResult.resolve({
              type: 'cached',
              entry: sharedCacheEntry,
            })
          }

          // Trigger a background revalidation when the entry is stale (past its
          // `revalidate`), so the next read gets a fresh value without blocking
          // this one. Development additionally re-warms on every dynamic
          // request render in two cases where the dev in-memory entry would
          // otherwise read back as fresh, so a subsequent reload still shows a
          // fresh value. The first is with the in-memory cache disabled
          // (`cacheMaxMemorySize: 0`), where built-in entries keep their
          // resolved (potentially non-dynamic) cache life. The second is a
          // short-`expire` entry (an explicit dynamic or client-only cache,
          // e.g. `cacheLife({ expire: 0 })`), which is retained for at least
          // `MIN_PRERENDERABLE_EXPIRE` so it is served from the cache; this
          // also covers custom handlers, re-executing and writing through to
          // the backing.
          let shouldTriggerBackgroundRevalidation =
            currentTime > entry.timestamp + entry.revalidate * 1000
          if (
            !shouldTriggerBackgroundRevalidation &&
            process.env.__NEXT_DEV_SERVER &&
            (entry.expire < MIN_PRERENDERABLE_EXPIRE ||
              (isMemoryCacheDisabled() && !isCustomCacheHandler(kind)))
          ) {
            switch (workUnitStore.type) {
              case 'request':
                shouldTriggerBackgroundRevalidation = true
                break
              case 'cache':
              case 'private-cache':
              case 'prerender':
              case 'prerender-runtime':
              case 'prerender-legacy':
              case 'unstable-cache':
              case 'build-time-generator':
                break
              default:
                workUnitStore satisfies never
            }
          }

          if (
            shouldTriggerBackgroundRevalidation &&
            // The revalidation observed before the lookup may have finished.
            observedRevalidation === undefined &&
            // A new revalidation may have started since the lookup began.
            !backgroundRevalidations.has(cacheHandlerKey)
          ) {
            const revalidateCacheHandlerKey = cacheHandlerKey
            // Defer the call so synchronous setup errors reject the background
            // task instead of failing the stale response. This also lets us
            // register the task before generation starts.
            const revalidatePromise = Promise.resolve()
              .then(() =>
                generateCacheEntry(
                  workStore,
                  // The background revalidation preserves the outer store for
                  // reading (e.g. implicitTags) but skips propagation of cache
                  // life and tags back to the outer scope.
                  { ...cacheContext, skipPropagation: true },
                  clientReferenceManifest,
                  encodedCacheKeyParts,
                  plainCacheKey,
                  fn,
                  timeoutError,
                  deadlockError
                )
              )
              .then(async (result) => {
                if (result.type === 'cached') {
                  const { pendingCacheResult } = result

                  // The RDC preserves the value served by this render for
                  // subsequent render passes. Only the cache handler receives
                  // the regenerated entry.
                  const pendingWrite = cacheHandler
                    ? saveToCacheHandler(
                        cacheHandler,
                        id,
                        cacheHandlerKeyBase,
                        pendingCacheResult,
                        rootParams
                      )
                    : pendingCacheResult.then(() => {})

                  await pendingWrite
                }
              })
              .finally(() => {
                if (
                  backgroundRevalidations.get(revalidateCacheHandlerKey) ===
                  revalidatePromise
                ) {
                  backgroundRevalidations.delete(revalidateCacheHandlerKey)
                }
              })
            backgroundRevalidations.set(
              revalidateCacheHandlerKey,
              revalidatePromise
            )
            revalidatePromise.catch((error) => {
              debug?.(
                logPrefix,
                'background cache revalidation failed for',
                revalidateCacheHandlerKey,
                error
              )
            })
            workStore.pendingRevalidateWrites ??= []
            workStore.pendingRevalidateWrites.push(revalidatePromise)
          }
        }
      }
    } catch (error) {
      resolvableSharedCacheResult.reject(error)
      throw error
    }
  }

  // Logs are replayed even if it's a hit - to ensure we see them on the client eventually.
  // If we didn't then the client wouldn't see the logs if it was seeded from a prewarm that
  // never made it to the client. However, this also means that you see logs even when the
  // cached function isn't actually re-executed. We should instead ensure prewarms always
  // make it to the client. Another issue is that this will cause double logging in the
  // server terminal. Once while generating the cache entry and once when replaying it on
  // the server, which is required to pick it up for replaying again on the client.
  const replayConsoleLogs = true

  const serverConsumerManifest = {
    // moduleLoading must be null because we don't want to trigger preloads of ClientReferences
    // to be added to the consumer. Instead, we'll wait for any ClientReference to be emitted
    // which themselves will handle the preloading.
    moduleLoading: null,
    moduleMap: getRscModuleMappingForUseCache(),
    serverModuleMap: getServerModuleMap(),
  }

  if (deferredClientTempRefs) {
    temporaryReferences = createClientTemporaryReferenceSet()
    populateClientTemporaryReferences(cacheKeyParts, temporaryReferences)
  }

  return createFromReadableStream(stream, {
    findSourceMapURL,
    serverConsumerManifest,
    temporaryReferences,
    replayConsoleLogs,
    environmentName: 'Cache',
  })
}

/**
 * This returns cache key parts that cover everything that can affect the result of the cached
 * function (apart from the arguments). The implementation part is used by both the RDC and cache
 * handler, while the runtime env var state hash is only used by the cache handler. The RDC is
 * per-page and must reuse entries across rendering phases even if an env var changes between them.
 *
 * The parts cover:
 * - codeHash: the code itself that generates the return value
 *    - Notably, this excludes the following modules.  Those are included via the Next.js version anyway:
 *    - react, react-dom, private-next-rsc-server-reference, private-next-rsc-cache-wrapper
 * - runtimeEnvVarsRead: the keys and values of runtime environment variables that the code reads
 * - runtimeEnvVarExistence: the unset/falsy/truthy state of runtime environment variables used in boolean contexts
 * - the version of Next.js (to account for RSC wire format changes, or use-cache-wrapper.ts changes)
 *
 * In case that granular information isn't available, fall back to
 * buildId/deploymentId/hmrRefreshHash, which is a correct hash but over-invalidates way too often.
 */
function computeCacheKeyImplementationPart(
  workStore: WorkStore,
  workUnitStore: WorkUnitStore,
  id: string
): {
  implementationPart: unknown
  runtimeEnvVarStateHash: string | undefined
} {
  const entry = workStore.durableUseCacheEntries
    ? getServerActionsManifest().node[id]
    : undefined
  const durabilityKey =
    entry?.workers?.[normalizeWorkerPageName(workStore.page)]?.durability
  if (entry && durabilityKey !== undefined) {
    const durability = entry.durability?.[durabilityKey]
    if (!durability) {
      throw new InvariantError(
        `Missing durability metadata for key "${durabilityKey}" of action "${id}" in the server reference manifest.`
      )
    }
    // use cache is only supported in Node.js runtime. So we can use the Node.js crypto module here.
    const crypto = require('crypto') as typeof import('crypto')
    let runtimeEnvVarStateHash = crypto
      // Hash the env var values, to not leak secrets into the cache key.
      .createHash('sha256')
      .update(
        [
          ...durability.runtimeEnvVarsRead.map((k) => {
            // Make sure not to stringify `undefined` and `"undefined"` to the same value.
            return process.env[k] != null ? `${k}==${process.env[k]}` : k
          }),
          ...durability.runtimeEnvVarsExistence.map((k) => {
            const value = process.env[k]
            const state = value == null ? 'unset' : value ? 'truthy' : 'falsy'
            return `${k}~=${state}`
          }),
        ].join('\0') ?? ''
      )
      .digest('hex')

    // The env var state is added to the cache handler key separately so it
    // doesn't affect RDC lookups between rendering phases.
    return {
      implementationPart: [durability.codeHash, nextVersion],
      runtimeEnvVarStateHash,
    }
  } else {
    // Because the Action ID is not yet unique per implementation of that Action we can't
    // safely reuse the results across builds yet. In the meantime we add the buildId to the
    // arguments as a seed to ensure they're not reused. Remove this once Action IDs hash
    // the implementation.
    const buildId = workStore.deploymentId || workStore.buildId

    // In dev mode, when the HMR refresh hash is set, we include it in the
    // cache key. This ensures that cache entries are not reused when server
    // components have been edited. This is a very coarse approach. But it's
    // also only a temporary solution until Action IDs are unique per
    // implementation. Remove this once Action IDs hash the implementation.
    const hmrRefreshHash = getHmrRefreshHash(workUnitStore)

    // otherwise fall back to buildId and/or the HMR hash.
    if (hmrRefreshHash) {
      return {
        implementationPart: [buildId, hmrRefreshHash],
        runtimeEnvVarStateHash: undefined,
      }
    }
    if (cachedBuildIdKey !== buildId || cachedBuildIdTuple === undefined) {
      cachedBuildIdKey = buildId
      cachedBuildIdTuple = [buildId]
    }
    return {
      implementationPart: cachedBuildIdTuple,
      runtimeEnvVarStateHash: undefined,
    }
  }
}

/**
 * A request store in `next start` never delays caches.
 * We only apply delays when the render will be used for
 * validation purposes.
 */
function isValidationRender(requestStore: RequestStore): boolean {
  return !!(
    process.env.__NEXT_CACHE_COMPONENTS &&
    // In dev we're always running validation.
    (process.env.__NEXT_DEV_SERVER ||
      // Build-time instant validation also uses a 'request' store.
      requestStore.validationSamples)
  )
}

/**
 * Returns `true` if the `'use cache'` function is the page component itself,
 * or `generateMetadata`/`generateViewport` in a page file.
 */
function isPageSegmentFunction(
  args: any[]
): args is [UseCachePageProps, ...unknown[]] {
  const [maybeProps] = args

  return (
    maybeProps !== null &&
    typeof maybeProps === 'object' &&
    (maybeProps as UseCachePageProps).$$isPage === true
  )
}

/**
 * Returns `true` if the `'use cache'` function is the layout component itself,
 * or `generateMetadata`/`generateViewport` in a layout file.
 */
function isLayoutSegmentFunction(
  args: any[]
): args is [UseCacheLayoutProps, ...unknown[]] {
  const [maybeProps] = args

  return (
    maybeProps !== null &&
    typeof maybeProps === 'object' &&
    (maybeProps as UseCacheLayoutProps).$$isLayout === true
  )
}

function shouldForceRevalidate(
  workStore: WorkStore,
  workUnitStore: WorkUnitStore
): boolean {
  if (workStore.isOnDemandRevalidate || workStore.isDraftMode) {
    return true
  }

  if (process.env.__NEXT_DEV_SERVER) {
    switch (workUnitStore.type) {
      case 'request':
        return workUnitStore.headers.get('cache-control') === 'no-cache'
      case 'cache':
      case 'private-cache':
        return workUnitStore.forceRevalidate
      case 'prerender-runtime':
      case 'prerender':
      case 'prerender-client':
      case 'validation-client':
      case 'prerender-legacy':
      case 'unstable-cache':
      case 'build-time-generator':
        break
      default:
        workUnitStore satisfies never
    }
  }

  return false
}

function shouldDiscardCacheEntry(
  entry: Pick<CacheEntry, 'tags' | 'timestamp'>,
  workStore: WorkStore,
  workUnitStore: WorkUnitStore,
  implicitTags: string[],
  implicitTagsExpiration: number,
  logPrefix: string
): boolean {
  // If the cache entry was created before any of the implicit tags were
  // revalidated last, we need to discard it.
  if (entry.timestamp <= implicitTagsExpiration) {
    debug?.(
      logPrefix,
      'entry was created at',
      entry.timestamp,
      'before implicit tags were revalidated at',
      implicitTagsExpiration
    )

    return true
  }

  // During prerendering, we ignore recently revalidated tags. In dev mode, we
  // can assume that the dynamic dev rendering will have discarded and recreated
  // the affected cache entries, and we don't want to discard those again during
  // the prerender validation. During build-time prerendering, there will never
  // be any pending revalidated tags.
  switch (workUnitStore.type) {
    case 'prerender':
      return false
    case 'prerender-runtime':
    case 'prerender-client':
    case 'validation-client':
    case 'prerender-legacy':
    case 'request':
    case 'cache':
    case 'private-cache':
    case 'unstable-cache':
    case 'build-time-generator':
      break
    default:
      workUnitStore satisfies never
  }

  // If the cache entry contains revalidated tags that the cache handler might
  // not know about yet, we need to discard it.
  if (
    entry.tags.some((tag) =>
      isRevalidatedAfter(tag, entry.timestamp, workStore, logPrefix)
    )
  ) {
    return true
  }

  // Finally, if any of the implicit tags have been revalidated recently, we
  // also need to discard the cache entry.
  if (
    implicitTags.some((tag) =>
      isRevalidatedAfter(tag, entry.timestamp, workStore, logPrefix)
    )
  ) {
    return true
  }

  return false
}

/**
 * Whether `tag` was revalidated after an entry created at `entryTimestamp`,
 * which makes that entry stale. An entry produced after the revalidation
 * already reflects it and is still usable.
 */
function isRevalidatedAfter(
  tag: string,
  entryTimestamp: number,
  workStore: WorkStore,
  logPrefix: string
): boolean {
  const {
    previouslyRevalidatedTags,
    pendingRevalidatedTags,
    requestStartTime,
  } = workStore

  // Was the tag previously revalidated (e.g. by a redirecting server action)?
  // That happened in an earlier request and carries no timestamp of its own, so
  // it counts as having happened when this request started.
  if (
    entryTimestamp <= requestStartTime &&
    previouslyRevalidatedTags.includes(tag)
  ) {
    debug?.(logPrefix, 'tag', tag, 'was previously revalidated')

    return true
  }

  // It could also have been revalidated by the currently running server action.
  // In this case the revalidation might not have been fully propagated by a
  // remote cache handler yet, so we read it from the pending tags in the work
  // store.
  if (
    pendingRevalidatedTags?.some(
      (item) => item.tag === tag && item.revalidatedAt > entryTimestamp
    )
  ) {
    debug?.(logPrefix, 'tag', tag, 'was just revalidated')

    return true
  }

  return false
}
