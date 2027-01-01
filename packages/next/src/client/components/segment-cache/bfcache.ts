import { DYNAMIC_STALETIME_MS } from '../router-reducer/reducers/navigate-reducer'
import type { CacheNode } from '../../../shared/lib/app-router-types'
import type { VaryParams } from '../../../shared/lib/segment-cache/vary-params-decoding'
import type { SegmentRequestKey } from '../../../shared/lib/segment-cache/segment-value-encoding'
import type { VaryPath } from './vary-path'

/**
 * Sentinel value indicating that no per-page dynamic stale time was provided.
 * When this is the dynamicStaleTime, the default DYNAMIC_STALETIME_MS is used.
 */
export const UnknownDynamicStaleTime = -1

/**
 * Converts a dynamic stale time (in seconds, as sent by the server in the `d`
 * field of the Flight response) to an absolute staleAt timestamp. When the
 * value is unknown, falls back to the global DYNAMIC_STALETIME_MS.
 */
export function computeDynamicStaleAt(
  now: number,
  dynamicStaleTimeSeconds: number
): number {
  return dynamicStaleTimeSeconds !== UnknownDynamicStaleTime
    ? now + dynamicStaleTimeSeconds * 1000
    : now + DYNAMIC_STALETIME_MS
}
import {
  setInCacheMap,
  getFromCacheMap,
  EntryStatus,
  type UnknownMapEntry,
  type CacheMap,
  createCacheMap,
} from './cache-map'

export type BFCacheEntry = {
  rsc: React.ReactNode | null
  prefetchRsc: React.ReactNode | null

  // The source of the params `rsc` depends on, copied from the CacheNode that
  // wrote this entry (see CacheNode.varyParams). A restored node reads it to
  // decide whether a later navigation can keep its data.
  varyParams: VaryParams | null

  // The bfcacheId of the CacheNode that wrote this entry. Restored on
  // history-traversal navigations so that `useRouter().bfcacheId` is stable
  // across back/forward, even without `cacheComponents` Activity preservation.
  bfcacheId: number

  ref: UnknownMapEntry | null
  size: number
  // The time at which this data was received. Used to compute the stale time
  // for dynamic prefetches (which use STATIC_STALETIME_MS instead of
  // DYNAMIC_STALETIME_MS). Stored explicitly because staleAt may be
  // overridden by a per-page unstable_dynamicStaleTime, which would break
  // any reverse calculation from staleAt.
  navigatedAt: number
  staleAt: number
  version: number
  // A BFCacheEntry always represents a completed navigation, so the status is
  // always Fulfilled. The field exists so that BFCacheEntry conforms to the
  // MapValue protocol.
  status: EntryStatus.Fulfilled
}

const bfcacheMap: CacheMap<BFCacheEntry> = createCacheMap()

let currentBfCacheVersion = 0

// The version of each segment's BFCache entries, keyed by the segment's
// request key (the head of its vary path — see vary-path.ts). An entry is
// stamped with its request key's version when written, and a read treats
// the entry as expired when its version is older than the key's current
// version. This lets a refresh invalidate only the entries of the route
// being refreshed, instead of every route's entries: `router.refresh()`
// is documented to clear the Client Cache for the current route only.
// The global version above is retained as an epoch for prepared
// navigations (see getBFCacheVersion); it is bumped by every invalidation,
// scoped or not.
const bfCacheVersionsByRequestKey = new Map<SegmentRequestKey, number>()

export function getBFCacheVersion(): number {
  return currentBfCacheVersion
}

function getBFCacheVersionForRequestKey(
  requestKey: SegmentRequestKey
): number {
  return bfCacheVersionsByRequestKey.get(requestKey) ?? 0
}

export function invalidateBfCache(): void {
  if (typeof window === 'undefined') {
    return
  }
  currentBfCacheVersion++
  // Invalidate every entry, regardless of request key.
  for (const requestKey of bfCacheVersionsByRequestKey.keys()) {
    bfCacheVersionsByRequestKey.set(
      requestKey,
      getBFCacheVersionForRequestKey(requestKey) + 1
    )
  }
}

/**
 * Invalidates the BFCache entries of the given vary paths — i.e. the
 * segments of the route being refreshed. Entries for other routes are left
 * untouched, so navigating to them afterwards can still be served from the
 * client cache until their stale time elapses.
 *
 * The request key (the head of a vary path) identifies a segment, so this
 * invalidates every entry of that segment, including entries stored under
 * fallback keypaths. Note that dynamic segments share a request key across
 * param values, so refreshing one param value also invalidates the entries
 * of the other values of the same segment.
 */
export function invalidateBFCacheEntries(
  varyPaths: Iterable<VaryPath>
): void {
  if (typeof window === 'undefined') {
    return
  }
  currentBfCacheVersion++
  for (const varyPath of varyPaths) {
    const requestKey = varyPath.value
    bfCacheVersionsByRequestKey.set(
      requestKey,
      getBFCacheVersionForRequestKey(requestKey) + 1
    )
  }
}

export function writeToBFCache(
  now: number,
  varyPath: VaryPath,
  cacheNode: CacheNode,
  dynamicStaleAt: number
): void {
  if (typeof window === 'undefined') {
    return
  }

  const entry: BFCacheEntry = {
    rsc: cacheNode.rsc,
    prefetchRsc: cacheNode.prefetchRsc,

    varyParams: cacheNode.varyParams,

    bfcacheId: cacheNode.bfcacheId,

    ref: null,
    // TODO: This is just a heuristic. Getting the actual size of the segment
    // isn't feasible because it's part of a larger streaming response. The
    // LRU will still evict it, we just won't have a fully accurate total
    // LRU size. However, we'll probably remove the size tracking from the LRU
    // entirely and use memory pressure events instead.
    size: 100,

    navigatedAt: now,

    // A back/forward navigation will disregard the stale time. This field is
    // only relevant when staleTimes.dynamic is enabled or unstable_dynamicStaleTime
    // is exported by a page.
    staleAt: dynamicStaleAt,
    // Stamp the version of this segment's request key, so that only an
    // invalidation of this segment (or a global one) expires the entry.
    version: getBFCacheVersionForRequestKey(varyPath.value),
    status: EntryStatus.Fulfilled,
  }
  const isRevalidation = false
  // Record the request key so that a later global invalidation
  // (invalidateBfCache) can bump its version too.
  if (!bfCacheVersionsByRequestKey.has(varyPath.value)) {
    bfCacheVersionsByRequestKey.set(varyPath.value, 0)
  }
  setInCacheMap(bfcacheMap, varyPath, entry, isRevalidation)
}

/**
 * Patches the entry written for a segment before its dynamic response
 * arrived, with what the response filled in on the segment's CacheNode: the
 * per-page stale time from `unstable_dynamicStaleTime` (authoritative over
 * the default DYNAMIC_STALETIME_MS the entry was written with) and the
 * source of the params its data depends on. The entry shares the node's
 * deferred `rsc` promise, which the response resolves in place. Only the entry
 * that shares the node's `rsc` is updated; a refresh may have replaced the
 * entry at the same vary path, and that entry belongs to the newer node.
 *
 * TODO: This function exists because the entry gets `rsc` when it is written
 * but the stale time and vary params only later, through a second write that
 * has to find the entry again. The response should fill in all three as one
 * unit: make the pending CacheNode itself the thenable (like DeferredRsc, but
 * for the whole node) with an explicit pending → fulfilled/rejected
 * transition, so the entry holds the node and observes its resolution
 * directly, with nothing to look up or patch afterwards.
 */
export function updateBFCacheEntryFromDynamicResponse(
  varyPath: VaryPath,
  cacheNode: CacheNode,
  newStaleAt: number
): void {
  if (typeof window === 'undefined') {
    return
  }
  const isRevalidation = false
  // Read with staleness bypass (-1) so we can update even stale entries
  const entry = getFromCacheMap(
    -1,
    getBFCacheVersionForRequestKey(varyPath.value),
    bfcacheMap,
    varyPath,
    isRevalidation,
    false
  )
  if (entry !== null && entry.rsc === cacheNode.rsc) {
    entry.staleAt = newStaleAt
    entry.varyParams = cacheNode.varyParams
  }
}

export function readFromBFCache(varyPath: VaryPath): BFCacheEntry | null {
  if (typeof window === 'undefined') {
    return null
  }
  const isRevalidation = false
  return getFromCacheMap(
    // During a back/forward navigation, it doesn't matter how stale the data
    // might be. Pass -1 instead of the actual current time to bypass
    // staleness checks.
    -1,
    getBFCacheVersionForRequestKey(varyPath.value),
    bfcacheMap,
    varyPath,
    isRevalidation,
    false
  )
}

/**
 * Read an entry during the commit phase of a prepared navigation
 * (`router.experimental_prepare()`). Returns the entry only if it was written
 * at or after `preparedAt`, i.e. by the prepare phase or something newer. The
 * stale time is disregarded, the same as during a back/forward navigation.
 */
export function readFromBFCacheSincePreparedAt(
  preparedAt: number,
  varyPath: VaryPath
): BFCacheEntry | null {
  const entry = readFromBFCache(varyPath)
  return entry !== null && entry.navigatedAt >= preparedAt ? entry : null
}

export function readFromBFCacheDuringRegularNavigation(
  now: number,
  varyPath: VaryPath
): BFCacheEntry | null {
  if (typeof window === 'undefined') {
    return null
  }
  const isRevalidation = false
  return getFromCacheMap(
    now,
    getBFCacheVersionForRequestKey(varyPath.value),
    bfcacheMap,
    varyPath,
    isRevalidation,
    false
  )
}
