import type { CacheNode } from '../../../shared/lib/app-router-types'
import type React from 'react'
import { PrefetchHint } from '../../../shared/lib/app-router-types'
import {
  createVaryParams,
  readVaryParams,
  SEARCH_PARAMS_VARY_ID,
  type VaryParams,
} from '../../../shared/lib/segment-cache/vary-params-decoding'
import { readFulfilledValue } from '../../../shared/lib/rsc-transport'
import {
  NEXT_DID_POSTPONE_HEADER,
  NEXT_ROUTER_PREFETCH_HEADER,
  NEXT_ROUTER_PREFETCH_STATIC,
  NEXT_ROUTER_PREFETCH_RUNTIME_PREFETCH,
  NEXT_ROUTER_PREFETCH_RUNTIME_SHELL,
  NEXT_ROUTER_PREFETCH_RUNTIME_NAVIGATION,
  NEXT_ROUTER_SEGMENT_PREFETCH_HEADER,
  NEXT_ROUTER_STALE_TIME_HEADER,
  NEXT_ROUTER_STATE_TREE_HEADER,
  NEXT_URL,
  RSC_CONTENT_TYPE_HEADER,
  RSC_HEADER,
} from '../app-router-headers'
import {
  createFetch,
  createFromNextReadableStream,
  decodeBufferedResponse,
  decodeResponsePrefix,
  stripIsPartialByte,
  type RSCResponse,
  type RequestHeaders,
} from '../router-reducer/fetch-server-response'
import { fetch } from './fetch'
import {
  pingPrefetchTask,
  isPrefetchTaskDirty,
  type PrefetchTask,
  type PrefetchSubtaskResult,
} from './scheduler'
import {
  type RouteVaryPath,
  type VaryPath,
  getRouteVaryPath,
  getFulfilledRouteVaryPath,
  getFulfilledSegmentVaryPath,
  getSegmentVaryPathForRequest,
  getStaticSegmentVaryPathForRequest,
  getShellSegmentVaryPath,
  cloneVaryPathWithNewSearchParams,
} from './vary-path'
import { createHrefFromUrl } from '../router-reducer/create-href-from-url'
import type {
  NormalizedPathname,
  NormalizedSearch,
  NormalizedNextUrl,
  RouteCacheKey,
} from './cache-key'
import { createCacheKey as createPrefetchRequestKey } from './cache-key'
import {
  getPathnameFromRequestURL,
  getRenderedPathname,
  getRenderedSearch,
  normalizeRenderedSearch,
} from '../../route-params'
import {
  createCacheMap,
  getFromCacheMap,
  setInCacheMap,
  setSizeInCacheMap,
  deleteFromCacheMap,
  isValueExpired,
  EntryStatus,
  type CacheMap,
  type UnknownMapEntry,
} from './cache-map'
export { EntryStatus } from './cache-map'
import {
  convertSegmentPathToStaticExportFilename,
  HEAD_REQUEST_KEY,
  ROOT_SEGMENT_REQUEST_KEY,
  type SegmentRequestKey,
} from '../../../shared/lib/segment-cache/segment-value-encoding'
import type {
  DynamicNavigationFlightResponse,
  FlightRouterState,
  InitialRSCPayload,
  NavigationFlightResponse,
  PrefetchFlightResponse,
} from '../../../shared/lib/app-router-types'
import { prepareFlightRouterStateForRequest } from '../../flight-data-helpers'
import { STATIC_STALETIME_MS, getStaleTimeMs } from './staletimes'
import {
  type RSCSegmentData,
  type RouteTree,
  type RefreshState,
  type RootRouteTree,
  type RouteTreeAccumulator,
  createRootRouteTree,
  getHeadRequestKey,
  createMetadataRouteTree,
  convertRootFlightRouterStateToRouteTree,
  rebaseInactiveRouteTree,
  convertFlightRouterStateToRouteTree,
  convertRouteTreeToFlightRouterState,
} from './route-tree'
import { pingVisibleLinksIfLoaded } from '../client-runtime-hooks'
import { AppStage, Completeness } from './types'
import { createPromiseWithResolvers } from '../../../shared/lib/promise-with-resolvers'
import { readFromBFCache, UnknownDynamicStaleTime } from './bfcache'
import {
  discoverKnownRoute,
  matchKnownRoute,
  type KnownRoutePart,
} from './optimistic-routes'
import {
  createNavigationSeed,
  decodeTransportTreeIntoRouteTree,
  readFulfilledStaleTimeSeconds,
} from './decode-server-response'
import { getNavigationBuildId } from '../../navigation-build-id'
import { reportGlobalError } from '../../react-client-callbacks/report-global-error'
import { NEXT_NAV_DEPLOYMENT_ID_HEADER } from '../app-router-headers'

export {
  getStaleTimeMs,
  type RSCSegmentData,
  type RouteTree,
  type RefreshState,
  type RootRouteTree,
  type RouteTreeAccumulator,
  createRootRouteTree,
  getHeadRequestKey,
  createMetadataRouteTree,
  convertRootFlightRouterStateToRouteTree,
  rebaseInactiveRouteTree,
  convertFlightRouterStateToRouteTree,
  convertRouteTreeToFlightRouterState,
}

// How long a rejected cache entry blocks re-fetching before it may be
// retried (its staleAt is set this far in the future).
const REJECTION_BACKOFF_MS = 10 * 1000

/**
 * The staleAt to reject entries with when a prefetch fails: if we're
 * offline, expire immediately (-1) so the entry is re-fetched once the
 * scheduler is re-pinged after connectivity is restored; otherwise apply a
 * short backoff. (Unlike navigations and server actions, prefetches don't
 * await `waitForConnection`.)
 */
function getPrefetchErrorStaleAt(error: unknown): number {
  if (process.env.__NEXT_USE_OFFLINE) {
    const { checkOfflineError } =
      require('../offline') as typeof import('../offline')
    if (checkOfflineError(error)) {
      return -1
    }
  }
  return Date.now() + REJECTION_BACKOFF_MS
}

// A note on async/await when working in the prefetch cache:
//
// Most async operations in the prefetch cache should *not* use async/await,
// Instead, spawn a subtask that writes the results to a cache entry, and attach
// a "ping" listener to notify the prefetch queue to try again.
//
// The reason is we need to be able to access the segment cache and traverse its
// data structures synchronously. For example, if there's a synchronous update
// we can take an immediate snapshot of the cache to produce something we can
// render. Limiting the use of async/await also makes it easier to avoid race
// conditions, which is especially important because is cache is mutable.
//
// Another reason is that while we're performing async work, it's possible for
// existing entries to become stale, or for Link prefetches to be removed from
// the queue. For optimal scheduling, we need to be able to "cancel" subtasks
// that are no longer needed. So, when a segment is received from the server, we
// restart from the root of the tree that's being prefetched, to confirm all the
// parent segments are still cached. If the segment is no longer reachable from
// the root, then it's effectively canceled. This is similar to the design of
// Rust Futures, or React Suspense.

/**
 * The output of a single segment from an RSC server response, stored
 * directly on the RouteTree node it describes.
 *
 * `rsc` may be null: that means the response skipped this segment — it
 * acknowledged the position without rendering it (e.g. an ancestor of a
 * rendered subtree that the client is expected to already have). This is
 * distinct from the RouteTree node's `data` slot being null, which means
 * the response carried no information about the segment at all.
 */
export function doesRouteStructureMatch<TCurrent, TNext>(
  currentTree: RouteTree<TCurrent>,
  nextTree: RouteTree<TNext>
): boolean {
  // The request key includes the param names and types, but not the values.
  if (currentTree.requestKey !== nextTree.requestKey) {
    return false
  }
  // The root request key is always empty (even for global Not Found), so we
  // have to compare the root segment directly.
  return (
    nextTree.requestKey !== ROOT_SEGMENT_REQUEST_KEY ||
    currentTree.segment === nextTree.segment
  )
}

type RouteCacheEntryShared = {
  // This is false only if we're certain the route cannot be intercepted. It's
  // true in all other cases, including on initialization when we haven't yet
  // received a response from the server.
  couldBeIntercepted: boolean

  // The node in the known route tree whose pattern this entry was predicted
  // from (see matchKnownRoute); the path from the root to that node is the
  // URL shape. Null for entries the server resolved. A predicted entry is a
  // guess that the URL's rewrite (if any) behaves statically; if the server's
  // rendered tree diverges from it, the node is marked so the shape is never
  // predicted again (see KnownRoutePart.hasDynamicRewrite).
  //
  // This is declared on every entry variant (not just fulfilled entries) so
  // that all RouteCacheEntry objects share a single hidden class; it is
  // pre-initialized to `null` when the entry is created.
  predictedFrom: KnownRoutePart | null

  // Map-related fields.
  ref: UnknownMapEntry | null
  size: number
  staleAt: number
  version: number
}

export type PendingRouteCacheEntry = RouteCacheEntryShared & {
  status: EntryStatus.Empty | EntryStatus.Pending
  blockedTasks: Set<PrefetchTask> | null
  canonicalUrl: null
  renderedSearch: null
  root: null
  supportsPerSegmentPrefetching: false
}

type RejectedRouteCacheEntry = RouteCacheEntryShared & {
  status: EntryStatus.Rejected
  blockedTasks: Set<PrefetchTask> | null
  canonicalUrl: null
  renderedSearch: null
  root: null
  supportsPerSegmentPrefetching: boolean
}

export type FulfilledRouteCacheEntry = RouteCacheEntryShared & {
  status: EntryStatus.Fulfilled
  blockedTasks: null
  canonicalUrl: string
  renderedSearch: NormalizedSearch
  root: RootRouteTree<null>
  supportsPerSegmentPrefetching: boolean
}

export type RouteCacheEntry =
  | PendingRouteCacheEntry
  | FulfilledRouteCacheEntry
  | RejectedRouteCacheEntry

type SegmentCacheEntryShared = {
  /**
   * How far the render that produced this entry went, and what's still
   * missing at that stage. A fulfilled entry records what its payload says
   * (see writeSegmentDataIntoCache). A pending entry records what we expect
   * its request to return, and a rejected entry keeps those values. An Empty
   * entry only has placeholders. The scheduler uses these to check whether
   * an entry has what a prefetch needs (see doesEntrySatisfyPrefetch), and
   * isExistingSegmentEntryPreferred uses them to pick between two entries.
   */
  stage: AppStage
  completeness: Completeness

  /**
   * True if this entry was fulfilled from a fallback shell response (the page
   * had not yet been prerendered with concrete params). The scheduler uses
   * this to retry the static prefetch, since a more complete version may
   * become available once the server's background regeneration finishes.
   *
   * Distinct from completeness: a fully-prerendered PPR page can have partial
   * segments that should NOT be retried. See `NavigationFlightResponse['f']`.
   */
  isUpgradeableISRFallback: boolean

  // Map-related fields.
  ref: UnknownMapEntry | null
  size: number
  staleAt: number
  version: number
}

export type EmptySegmentCacheEntry = SegmentCacheEntryShared & {
  status: EntryStatus.Empty
  blockedTasks: Set<PrefetchTask> | null
  rsc: null
  promise: null
}

export type PendingSegmentCacheEntry = SegmentCacheEntryShared & {
  status: EntryStatus.Pending
  blockedTasks: Set<PrefetchTask> | null
  rsc: null
  promise: null | PromiseWithResolvers<FulfilledSegmentCacheEntry | null>
}

type RejectedSegmentCacheEntry = SegmentCacheEntryShared & {
  status: EntryStatus.Rejected
  blockedTasks: Set<PrefetchTask> | null
  rsc: null
  promise: null
}

export type FulfilledSegmentCacheEntry = SegmentCacheEntryShared & {
  status: EntryStatus.Fulfilled
  blockedTasks: null
  rsc: React.ReactNode | null
  // The source of the params `rsc` depends on, recorded under exactly the
  // condition the entry's key trusts it (see the re-key derivation in
  // writeSegmentDataIntoCache). Null means unknown: consumers assume the
  // output depends on every param. A navigation that renders this entry's
  // `rsc` as its final data carries it onto the CacheNode.
  varyParams: VaryParams | null
  promise: null
}

export type SegmentCacheEntry =
  | EmptySegmentCacheEntry
  | PendingSegmentCacheEntry
  | RejectedSegmentCacheEntry
  | FulfilledSegmentCacheEntry

export type NonEmptySegmentCacheEntry = Exclude<
  SegmentCacheEntry,
  EmptySegmentCacheEntry
>

const isOutputExportMode =
  process.env.NODE_ENV === 'production' &&
  process.env.__NEXT_CONFIG_OUTPUT === 'export'

export const MetadataOnlyRequestTree: FlightRouterState = [
  '',
  {},
  null,
  'metadata-only',
]

const routeCacheMap: CacheMap<RouteCacheEntry> = createCacheMap()

/**
 * The shared segment cache map. Segment cache functions do not access this
 * ambiently — every unit of work is bound to a map when it is created, and
 * reads and writes receive that map explicitly:
 *
 * - A prefetch task captures its map when it is scheduled
 *   (`PrefetchTask.segmentCacheMap` in scheduler.ts). Almost always this one;
 *   a task scheduled while the Instant Navigation Testing lock is held gets
 *   the lock scope's private map instead (which starts empty and is discarded
 *   at release), so a locked navigation observes only data fetched under the
 *   lock — never a stale entry left in the shared cache by an earlier
 *   navigation, prefetch, or scope.
 * - A locked navigation inherits the map of the prefetch task that drives it
 *   (see `ensurePrefetchThenNavigate` in navigation.ts).
 * - Everything else — unlocked navigations, hydration, and router work that
 *   is not a captured navigation (refreshes, history-traversal restores,
 *   server-action redirects, server patches) — uses this shared map
 *   directly, even while a lock is held.
 *
 * Binding at creation means a task queued before a lock scope begins never
 * leaks entries into the scope's map (or reads out of it), and a scope task's
 * late responses never leak into the shared map.
 */
export const segmentCacheMap: CacheMap<SegmentCacheEntry> = createCacheMap()

// All invalidation listeners for the whole cache are tracked in single set.
// Since we don't yet support tag or path-based invalidation, there's no point
// tracking them any more granularly than this. Once we add granular
// invalidation, that may change, though generally the model is to just notify
// the listeners and allow the caller to poll the prefetch cache with a new
// prefetch task if desired.
let invalidationListeners: Set<PrefetchTask> | null = null

// Incrementing counters used to track cache invalidations. Route and segment
// caches have separate versions so they can be invalidated independently.
// Invalidation does not eagerly evict anything from the cache; entries are
// lazily evicted when read.
let currentRouteCacheVersion = 0
let currentSegmentCacheVersion = 0

export function getCurrentRouteCacheVersion(): number {
  return currentRouteCacheVersion
}

export function getCurrentSegmentCacheVersion(): number {
  return currentSegmentCacheVersion
}

/**
 * Invalidates all prefetch cache entries (both route and segment caches).
 *
 * After invalidation, triggers re-prefetching of visible links and notifies
 * invalidation listeners.
 */
function notifyCacheInvalidation(
  nextUrl: string | null,
  root: RootRouteTree<CacheNode>
): void {
  pingVisibleLinksIfLoaded(nextUrl, root)
  pingInvalidationListeners(nextUrl, root)
}

export function invalidateEntirePrefetchCache(
  nextUrl: string | null,
  root: RootRouteTree<CacheNode>
): void {
  currentRouteCacheVersion++
  currentSegmentCacheVersion++
  notifyCacheInvalidation(nextUrl, root)
}

export function invalidateRouteCacheEntries(
  nextUrl: string | null,
  root: RootRouteTree<CacheNode>
): void {
  currentRouteCacheVersion++
  notifyCacheInvalidation(nextUrl, root)
}

export function invalidateSegmentCacheEntries(
  nextUrl: string | null,
  root: RootRouteTree<CacheNode>
): void {
  currentSegmentCacheVersion++
  notifyCacheInvalidation(nextUrl, root)
}

function attachInvalidationListener(task: PrefetchTask): void {
  // This function is called whenever a prefetch task reads a cache entry. If
  // the task has an onInvalidate function associated with it — i.e. the one
  // optionally passed to router.prefetch(onInvalidate) — then we attach that
  // listener to the every cache entry that the task reads. Then, if an entry
  // is invalidated, we call the function.
  if (task.onInvalidate !== null) {
    if (invalidationListeners === null) {
      invalidationListeners = new Set([task])
    } else {
      invalidationListeners.add(task)
    }
  }
}

function notifyInvalidationListener(task: PrefetchTask): void {
  const onInvalidate = task.onInvalidate
  if (onInvalidate !== null) {
    // Clear the callback from the task object to guarantee it's not called more
    // than once.
    task.onInvalidate = null

    // This is a user-space function, so we must wrap in try/catch.
    try {
      onInvalidate()
    } catch (error) {
      reportGlobalError(error)
    }
  }
}

export function pingInvalidationListeners(
  nextUrl: string | null,
  root: RootRouteTree<CacheNode>
): void {
  // The rough equivalent of pingVisibleLinks, but for onInvalidate callbacks.
  // This is called when the Next-Url or the base tree changes, since those
  // may affect the result of a prefetch task. It's also called after a
  // cache invalidation.
  if (invalidationListeners !== null) {
    const tasks = invalidationListeners
    invalidationListeners = null
    for (const task of tasks) {
      if (isPrefetchTaskDirty(task, nextUrl, root)) {
        notifyInvalidationListener(task)
      }
    }
  }
}

export function readRouteCacheEntry(
  now: number,
  key: RouteCacheKey
): RouteCacheEntry | null {
  return (
    getFromCacheMap(
      now,
      currentRouteCacheVersion,
      routeCacheMap,
      getRouteVaryPath(key.pathname, key.search, key.nextUrl),
      false,
      false
    ) ??
    (process.env.__NEXT_OPTIMISTIC_ROUTING
      ? matchKnownRoute(now, key.pathname, key.search)
      : null)
  )
}

export function readSegmentCacheEntryForNavigation(
  now: number,
  map: CacheMap<SegmentCacheEntry>,
  varyPath: VaryPath,
  restrictToShell: boolean = false
): SegmentCacheEntry | null {
  const lookupVaryPath =
    process.env.__NEXT_EXPOSE_TESTING_API && restrictToShell
      ? getShellSegmentVaryPath(varyPath)
      : varyPath
  return (
    getFromCacheMap(
      now,
      currentSegmentCacheVersion,
      map,
      lookupVaryPath,
      false,
      true
    ) ??
    getFromCacheMap(
      now,
      currentSegmentCacheVersion,
      map,
      lookupVaryPath,
      false,
      false
    )
  )
}

export function waitForSegmentCacheEntry(
  pendingEntry: PendingSegmentCacheEntry
): Promise<FulfilledSegmentCacheEntry | null> {
  return (pendingEntry.promise ??=
    createPromiseWithResolvers<FulfilledSegmentCacheEntry | null>()).promise
}

function createDetachedRouteCacheEntry(): PendingRouteCacheEntry {
  return {
    canonicalUrl: null,
    status: EntryStatus.Empty,
    blockedTasks: null,
    root: null,
    // This is initialized to true because we don't know yet whether the route
    // could be intercepted. It's only set to false once we receive a response
    // from the server.
    couldBeIntercepted: true,
    // Similarly, we don't yet know if the route supports PPR.
    supportsPerSegmentPrefetching: false,
    predictedFrom: null,
    renderedSearch: null,

    // Map-related fields
    ref: null,
    size: 0,
    // Since this is an empty entry, there's no reason to ever evict it. It will
    // be updated when the data is populated.
    staleAt: Infinity,
    version: getCurrentRouteCacheVersion(),
  }
}

/**
 * Checks if an entry for a route exists in the cache. If so, it returns the
 * entry, If not, it adds an empty entry to the cache and returns it.
 */
export function readOrCreateRouteCacheEntry(
  now: number,
  task: PrefetchTask,
  key: RouteCacheKey
): RouteCacheEntry {
  attachInvalidationListener(task)

  const existingEntry = readRouteCacheEntry(now, key)
  if (existingEntry !== null) {
    return existingEntry
  }
  // Create a pending entry and add it to the cache.
  const pendingEntry = createDetachedRouteCacheEntry()
  const varyPath: RouteVaryPath = getRouteVaryPath(
    key.pathname,
    key.search,
    key.nextUrl
  )
  const isRevalidation = false
  setInCacheMap(routeCacheMap, varyPath, pendingEntry, isRevalidation)
  return pendingEntry
}

// TODO: This function predates the new optimisticRouting feature and will be
// removed once optimisticRouting is stable. The new mechanism (matchKnownRoute)
// handles search param variations more robustly as part of the general route
// prediction system. This fallback remains for when optimisticRouting is
// disabled (staticChildren is null).
export function deprecated_requestOptimisticRouteCacheEntry(
  now: number,
  requestedUrl: URL,
  nextUrl: string | null
): FulfilledRouteCacheEntry | null {
  // This function is called during a navigation when there was no matching
  // route tree in the prefetch cache. Before de-opting to a blocking,
  // unprefetched navigation, we will first attempt to construct an "optimistic"
  // route tree by checking the cache for similar routes.
  //
  // Check if there's a route with the same pathname, but with different
  // search params. We can then base our optimistic route tree on this entry.
  //
  // Conceptually, we are simulating what would happen if we did perform a
  // prefetch the requested URL, under the assumption that the server will
  // not redirect or rewrite the request in a different manner than the
  // base route tree. This assumption might not hold, in which case we'll have
  // to recover when we perform the dynamic navigation request. However, this
  // is what would happen if a route were dynamically rewritten/redirected
  // in between the prefetch and the navigation. So the logic needs to exist
  // to handle this case regardless.

  // Look for a route with the same pathname, but with an empty search string.
  // TODO: There's nothing inherently special about the empty search string;
  // it's chosen somewhat arbitrarily, with the rationale that it's the most
  // likely one to exist. But we should update this to match _any_ search
  // string. The plan is to generalize this logic alongside other improvements
  // related to "fallback" cache entries.
  const requestedSearch = requestedUrl.search as NormalizedSearch
  if (requestedSearch === '') {
    // The caller would have already checked if a route with an empty search
    // string is in the cache. So we can bail out here.
    return null
  }
  const urlWithoutSearchParams = new URL(requestedUrl)
  urlWithoutSearchParams.search = ''
  const routeWithNoSearchParams = readRouteCacheEntry(
    now,
    createPrefetchRequestKey(urlWithoutSearchParams.href, nextUrl)
  )

  if (
    routeWithNoSearchParams === null ||
    routeWithNoSearchParams.status !== EntryStatus.Fulfilled
  ) {
    // Bail out of constructing an optimistic route tree. This will result in
    // a blocking, unprefetched navigation.
    return null
  }

  // Now we have a base route tree we can "patch" with our optimistic values.

  // Optimistically assume that redirects for the requested pathname do
  // not vary on the search string. Therefore, if the base route was
  // redirected to a different search string, then the optimistic route
  // should be redirected to the same search string. Otherwise, we use
  // the requested search string.
  const canonicalUrlForRouteWithNoSearchParams = new URL(
    routeWithNoSearchParams.canonicalUrl,
    requestedUrl.origin
  )
  const optimisticCanonicalSearch =
    canonicalUrlForRouteWithNoSearchParams.search !== ''
      ? // Base route was redirected. Reuse the same redirected search string.
        canonicalUrlForRouteWithNoSearchParams.search
      : requestedSearch

  // Similarly, optimistically assume that rewrites for the requested
  // pathname do not vary on the search string. Therefore, if the base
  // route was rewritten to a different search string, then the optimistic
  // route should be rewritten to the same search string. Otherwise, we use
  // the requested search string.
  const optimisticRenderedSearch =
    routeWithNoSearchParams.renderedSearch !== ''
      ? // Base route was rewritten. Reuse the same rewritten search string.
        routeWithNoSearchParams.renderedSearch
      : normalizeRenderedSearch(requestedSearch)

  const optimisticUrl = new URL(
    routeWithNoSearchParams.canonicalUrl,
    location.origin
  )
  optimisticUrl.search = optimisticCanonicalSearch
  const optimisticCanonicalUrl = createHrefFromUrl(optimisticUrl)

  const optimisticRouteTree = deprecated_createOptimisticRouteTree(
    routeWithNoSearchParams.root.tree,
    optimisticRenderedSearch
  )
  const baseMetadataTree = routeWithNoSearchParams.root.head
  const optimisticMetadataTree = createMetadataRouteTree(
    cloneVaryPathWithNewSearchParams(
      baseMetadataTree.varyPath,
      optimisticRenderedSearch
    ),
    baseMetadataTree.prefetchHints,
    null
  )

  // Clone the base route tree, and override the relevant fields with our
  // optimistic values.
  const optimisticEntry: FulfilledRouteCacheEntry = {
    canonicalUrl: optimisticCanonicalUrl,

    status: EntryStatus.Fulfilled,
    // This isn't cloned because it's instance-specific
    blockedTasks: null,
    root: createRootRouteTree(optimisticRouteTree, optimisticMetadataTree),
    couldBeIntercepted: routeWithNoSearchParams.couldBeIntercepted,
    supportsPerSegmentPrefetching:
      routeWithNoSearchParams.supportsPerSegmentPrefetching,
    predictedFrom: null,

    // Override the rendered search with the optimistic value.
    renderedSearch: optimisticRenderedSearch,

    // Map-related fields
    ref: null,
    size: 0,
    staleAt: routeWithNoSearchParams.staleAt,
    version: routeWithNoSearchParams.version,
  }

  // Do not insert this entry into the cache. It only exists so we can
  // perform the current navigation. Just return it to the caller.
  return optimisticEntry
}

function deprecated_createOptimisticRouteTree(
  tree: RouteTree<null>,
  newRenderedSearch: NormalizedSearch
): RouteTree<null> {
  // Create a new route tree that identical to the original one except for
  // the rendered search string, which is contained in the vary path.

  let clonedSlots: Map<string, RouteTree<null>> | null = null
  const originalSlots = tree.slots
  if (originalSlots !== null) {
    clonedSlots = new Map()
    for (const [parallelRouteKey, childTree] of originalSlots) {
      clonedSlots.set(
        parallelRouteKey,
        deprecated_createOptimisticRouteTree(childTree, newRenderedSearch)
      )
    }
  }

  // The shell vary path Fallbacks search params, so it's unaffected by the
  // new rendered search and can be reused as-is.
  return {
    requestKey: tree.requestKey,
    segment: tree.segment,
    shellVaryPath: tree.shellVaryPath,
    refreshState: tree.refreshState,
    // Optimistic trees are structure-only. (The input tree comes from the
    // route cache, which never carries render output.)
    data: null,
    varyPath: cloneVaryPathWithNewSearchParams(
      tree.varyPath,
      newRenderedSearch
    ),
    slots: clonedSlots,
    prefetchHints: tree.prefetchHints,
  }
}

/**
 * Checks if an entry for a segment exists in the cache. If so, it returns the
 * entry, If not, it adds an empty entry to the cache and returns it.
 */
function insertEmptySegment(
  now: number,
  map: CacheMap<SegmentCacheEntry>,
  varyPathForRequest: VaryPath,
  isRevalidation: boolean
): EmptySegmentCacheEntry {
  const entry = createDetachedSegmentCacheEntry(now)
  setInCacheMap(map, varyPathForRequest, entry, isRevalidation)
  return entry
}

export function readOrCreateSegmentCacheEntry(
  now: number,
  map: CacheMap<SegmentCacheEntry>,
  varyPath: VaryPath,
  varyPathForRequest: VaryPath
): SegmentCacheEntry {
  return (
    getFromCacheMap(
      now,
      currentSegmentCacheVersion,
      map,
      varyPath,
      false,
      false
    ) ?? insertEmptySegment(now, map, varyPathForRequest, false)
  )
}

export function readOrCreateRevalidatingSegmentEntry(
  now: number,
  map: CacheMap<SegmentCacheEntry>,
  varyPath: VaryPath,
  varyPathForRequest: VaryPath
): SegmentCacheEntry {
  return (
    getFromCacheMap(
      now,
      currentSegmentCacheVersion,
      map,
      varyPath,
      true,
      false
    ) ?? insertEmptySegment(now, map, varyPathForRequest, true)
  )
}

export function overwriteRevalidatingSegmentCacheEntry(
  now: number,
  map: CacheMap<SegmentCacheEntry>,
  varyPathForRequest: VaryPath
) {
  return insertEmptySegment(now, map, varyPathForRequest, true)
}

/**
 * Whether to keep an existing cache entry instead of replacing it with a new
 * one at the same keypath. (Shadow eviction uses `doesEntryCoverEntry`
 * instead.) This has to be strict and deterministic. Otherwise a
 * revalidation can read back the entry it meant to replace, and loop.
 *
 * We only keep the existing entry if it's strictly better. The more complete
 * entry wins, whatever its stage. If they're equally complete, the deeper
 * stage wins. If they're tied, the new entry replaces the old one. An Empty
 * entry never wins, because it has no data.
 */
function isExistingSegmentEntryPreferred(
  existingEntry: SegmentCacheEntry,
  candidateEntry: SegmentCacheEntry
): boolean {
  if (existingEntry.status === EntryStatus.Empty) {
    return false
  }
  // TODO: A Pending entry has no data yet, so we compare what we expect its
  // request to return. Should it ever win over fulfilled data that arrives in
  // the meantime?
  if (existingEntry.completeness !== candidateEntry.completeness) {
    return existingEntry.completeness > candidateEntry.completeness
  }
  return existingEntry.stage > candidateEntry.stage
}

/**
 * Whether `entry` has everything `other` has: at least the same stage, and at
 * least the same completeness. Shadow eviction uses this to tell whether a
 * more specific entry is still useful, since it might have param-specific
 * content that a more generic one doesn't. An Empty entry has no data, so it
 * covers nothing, and anything covers it.
 */
function doesEntryCoverEntry(
  entry: SegmentCacheEntry,
  other: SegmentCacheEntry
): boolean {
  if (other.status === EntryStatus.Empty) {
    return true
  }
  if (entry.status === EntryStatus.Empty) {
    return false
  }
  return entry.stage >= other.stage && entry.completeness >= other.completeness
}

export function upsertSegmentEntry(
  now: number,
  // The map the whole upsert (existing-entry read, insert, shadow eviction)
  // operates in. Prefetch response-write paths pass the spawning task's map
  // (`PrefetchTask.segmentCacheMap`), so a response that lands after a
  // testing-lock scope boundary still writes into the map its entries
  // live in.
  map: CacheMap<SegmentCacheEntry>,
  varyPath: VaryPath,
  candidateEntry: SegmentCacheEntry,
  // The fully concrete vary path a read for this segment position resolves
  // against (all concrete param values, i.e. `tree.varyPath`) — the most
  // specific path a read would use. Note this is the opposite of the
  // generalized keying path that `getSegmentVaryPathForRequest` computes.
  // Used to detect and evict stale entries at more specific keypaths that
  // would otherwise shadow the candidate. Pass null when there's no request
  // context; the shadow check is skipped.
  lookupVaryPath: VaryPath | null
): SegmentCacheEntry | null {
  // We have a new entry that has not yet been inserted into the cache. Before
  // we do so, we need to confirm whether it takes precedence over the existing
  // entry (if one exists).
  // TODO: We should not upsert an entry if its key was invalidated in the time
  // since the request was made. We can do that by passing the "owner" entry to
  // this function and confirming it's the same as `existingEntry`.

  if (isValueExpired(now, getCurrentSegmentCacheVersion(), candidateEntry)) {
    // The entry is expired. We cannot upsert it.
    return null
  }

  const existingEntry = getFromCacheMap(
    now,
    getCurrentSegmentCacheVersion(),
    map,
    varyPath,
    false,
    false
  )
  if (existingEntry !== null) {
    // Don't replace a more specific segment with a less-specific one. A case where this
    // might happen is if the existing segment was fetched via
    // `<Link prefetch={true}>`.
    if (isExistingSegmentEntryPreferred(existingEntry, candidateEntry)) {
      // The candidate does not supersede the existing entry. Leave the
      // existing entry in place and discard the candidate by not inserting it.
      //
      // We must not mutate the candidate here (e.g. downgrade it to Rejected or
      // null out its `rsc`). The caller does not transfer exclusive ownership
      // of it: it may already have been fulfilled, resolving its promise to a
      // waiter that holds the entry and reads `rsc` off it later. A navigation
      // seed is such a waiter, via `waitForSegmentCacheEntry`. Nulling `rsc`
      // after the fact resolves that read to `null`, so the waiter loses the
      // data it was about to render. Declining to insert it is enough: the
      // existing entry stays canonical, and the candidate keeps its valid (if
      // less complete) data for any waiter that already took it.
      return null
    }

    // Ping any tasks blocked on the existing entry before replacing it so they
    // re-run and pick up the new entry. Without this, tasks waiting on the
    // existing Empty/Pending entry would be stranded — the new fulfilled
    // candidate has no blockedTasks of its own.
    if (
      existingEntry.status === EntryStatus.Empty ||
      existingEntry.status === EntryStatus.Pending
    ) {
      pingBlockedTasks(existingEntry)
    }

    // Replace the existing entry by writing the candidate over its keypath
    // below (the same mechanism `overwriteRevalidatingSegmentCacheEntry`
    // uses). We intentionally do NOT call `deleteFromCacheMap` first: deleting
    // vacates the canonical slot, and `deleteMapEntry` promotes a pending
    // Revalidation-slot entry into the vacated slot — which the immediate
    // insert below would then silently overwrite. The in-flight revalidation
    // would vanish from the map, so the next scheduler pass would find an
    // empty revalidation slot and spawn a duplicate request instead of
    // deduping against it. Replacing in place never vacates the slot, so
    // promotion never runs and the pending revalidating entry stays in its
    // Revalidation slot where `readOrCreateRevalidatingSegmentEntry`'s dedupe
    // finds it.
    //
    // The displaced entry's map/LRU accounting is handled by the replacement
    // itself: `setMapEntryValue` drops the displaced value's `ref` and
    // `updateLruSize` swaps its size for the candidate's, which is exactly
    // what delete-then-insert did.
  }

  const isRevalidation = false
  setInCacheMap(map, varyPath, candidateEntry, isRevalidation)

  if (lookupVaryPath !== null) {
    evictShadowingSegmentEntries(now, map, lookupVaryPath, candidateEntry)
  }

  return candidateEntry
}

/**
 * Evicts stale entries at more specific keypaths that shadow a just-inserted
 * candidate entry.
 *
 * A response can be written to the cache at a MORE GENERIC vary path than the
 * path the request was issued against — for example, the server may report
 * that a segment doesn't vary on a param, so the entry is re-keyed with that
 * param as Fallback. Meanwhile, an older, less useful entry can exist at a
 * more specific path within the same fallback chain — for example, a partial
 * shell entry keyed with root params concrete (see
 * `getShellSegmentVaryPath`). Because segment lookup is
 * most-specific-match-wins, every subsequent read at the concrete request
 * path keeps returning the stale specific entry, and the more complete
 * generic entry is unreachable from that URL. That both wastes the completed
 * request and can loop: a prefetch task that revalidated the segment reads
 * back the same stale entry, decides it needs to revalidate again, and
 * repeats forever.
 *
 * The upsert is the one moment we know the ordering between the two entries:
 * the candidate was produced by a request for this segment position, and
 * `lookupVaryPath` is the fully concrete path a read for that position
 * resolves against, so any entry that a read at that path would return in the
 * candidate's stead is directly comparable to it. Precedence only applies to
 * entries at the same key. A more specific entry at a different key is only
 * useless if the candidate has everything it has (see `doesEntryCoverEntry`).
 * Otherwise it might have deeper, param-specific content. If the entry is
 * settled and the candidate covers it, we never want to match it again, so we
 * delete it. That makes the candidate reachable.
 *
 * Pending entries are never evicted here: they're owned by an in-flight
 * request that will settle them. Empty entries ARE evictable — they're
 * unclaimed placeholders with nothing in them, so they must not shadow real
 * data; their blocked tasks are pinged so they re-run against the candidate.
 */
function evictShadowingSegmentEntries(
  now: number,
  map: CacheMap<SegmentCacheEntry>,
  lookupVaryPath: VaryPath,
  candidateEntry: SegmentCacheEntry
): void {
  // There can in principle be multiple shadowing entries at successively less
  // specific keypaths, so loop until the read returns the candidate (or an
  // entry we don't supersede). Each iteration re-reads and re-checks from
  // scratch (in part because `deleteFromCacheMap` can promote a settled
  // Revalidation-slot value into the just-vacated slot, surfacing a new entry
  // at the same keypath). Each iteration deletes an entry from the map, so
  // the loop terminates naturally; the bound is defensive, and 32 is far
  // beyond any real fallback chain, which is bounded by the vary
  // path's length.
  for (let i = 0; i < 32; i++) {
    const shadowEntry = getFromCacheMap(
      now,
      getCurrentSegmentCacheVersion(),
      map,
      lookupVaryPath,
      false,
      false
    )
    if (shadowEntry === null || shadowEntry === candidateEntry) {
      // The candidate is reachable from the lookup path (or the read missed
      // entirely, e.g. because the candidate expired). Done.
      return
    }
    if (shadowEntry.status === EntryStatus.Pending) {
      // Don't evict a Pending entry. An in-flight request owns it, and it
      // will settle on its own. (An Empty entry is different. It has nothing
      // in it, so the candidate always covers it, and we evict it below. That
      // wakes any tasks blocked on it, so they run again and find the
      // candidate.)
      return
    }
    if (!doesEntryCoverEntry(candidateEntry, shadowEntry)) {
      // The shadowing entry has something the candidate doesn't, like a
      // deeper stage with param-specific content. Leave it, so reads at this
      // path keep finding it.
      return
    }
    // The candidate covers the shadowing entry. Evict it. Settled entries
    // shouldn't have blocked tasks (Fulfilled always has `blockedTasks:
    // null`, and Rejected entries were pinged at rejection), but an Empty
    // entry may have them — ping before deleting, matching the upsert-evict
    // pattern above.
    pingBlockedTasks(shadowEntry)
    deleteFromCacheMap(shadowEntry)
  }
}

export function createDetachedSegmentCacheEntry(
  now: number
): EmptySegmentCacheEntry {
  // Default stale time for pending segment cache entries. The actual stale time
  // is set when the entry is fulfilled with data from the server response.
  const staleAt = now + 30 * 1000
  const emptyEntry: EmptySegmentCacheEntry = {
    status: EntryStatus.Empty,
    blockedTasks: null,
    // Placeholders. They're replaced when a fetch is actually initiated.
    stage: AppStage.Shell,
    completeness: Completeness.NeedsRuntime,
    rsc: null,
    isUpgradeableISRFallback: false,
    promise: null,

    // Map-related fields
    ref: null,
    size: 0,
    staleAt,
    version: 0,
  }
  return emptyEntry
}

export function upgradeToPendingSegment(
  emptyEntry: EmptySegmentCacheEntry,
  // What we expect the request to return.
  stage: AppStage,
  completeness: Completeness
): PendingSegmentCacheEntry {
  // TODO(as-any): pre-existing cast, not yet reviewed
  // eslint-disable-next-line @next/internal/no-as-any
  const pendingEntry: PendingSegmentCacheEntry = emptyEntry as any
  pendingEntry.status = EntryStatus.Pending
  pendingEntry.stage = stage
  pendingEntry.completeness = completeness
  if (
    process.env.NODE_ENV !== 'production' &&
    completeness === Completeness.FullyComplete &&
    stage !== AppStage.Navigation
  ) {
    // Fully complete means nothing was left out, so it implies the
    // navigation stage.
    console.error(
      'Internal Next.js error: a segment cache entry is fully complete, but ' +
        'not at the navigation stage.'
    )
  }

  // Set the version here, since this is right before the request is initiated.
  // The next time the segment cache version is incremented, the entry will
  // effectively be evicted. This happens before initiating the request, rather
  // than when receiving the response, because it's guaranteed to happen
  // before the data is read on the server.
  pendingEntry.version = getCurrentSegmentCacheVersion()

  return pendingEntry
}

export function attemptToFulfillDynamicSegmentFromBFCache(
  now: number,
  segment: EmptySegmentCacheEntry,
  tree: RouteTree<RSCSegmentData | null>
): FulfilledSegmentCacheEntry | null {
  // Attempts to fulfill an empty segment cache entry using data from the
  // bfcache. This is only valid during a legacy full prefetch (i.e. one that
  // includes dynamic data), because the bfcache stores data from navigations
  // which always include dynamic data.

  // We always use the canonical vary path when checking the bfcache. This is
  // the same operation we'd use to access the cache during a
  // regular navigation.
  const varyPath = tree.varyPath

  // Read from the BFCache without expiring it (pass -1). We check freshness
  // ourselves using navigatedAt, because the BFCache's staleAt may have been
  // overridden by a per-page unstable_dynamicStaleTime and can't be used to
  // derive the original request time.
  const bfcacheEntry = readFromBFCache(varyPath)
  if (bfcacheEntry !== null) {
    // The stale time for dynamic prefetches (default: 5 mins) is different
    // from the stale time for regular navigations (default: 0 secs). Use
    // navigatedAt to compute the correct expiry for prefetch purposes.
    const dynamicPrefetchStaleAt =
      bfcacheEntry.navigatedAt + STATIC_STALETIME_MS
    if (now > dynamicPrefetchStaleAt) {
      return null
    }

    const pendingSegment = upgradeToPendingSegment(
      segment,
      AppStage.Navigation,
      Completeness.FullyComplete
    )
    return fulfillSegmentCacheEntry(
      pendingSegment,
      bfcacheEntry.rsc,
      dynamicPrefetchStaleAt,
      bfcacheEntry.varyParams,
      // bfcache data is concrete, never an ISR fallback.
      false,
      AppStage.Navigation,
      Completeness.FullyComplete
    )
  }
  return null
}

/**
 * Attempts to replace an existing segment cache entry with data from the
 * bfcache. Unlike `attemptToFulfillDynamicSegmentFromBFCache` (which fills an
 * empty entry), this creates a new entry and upserts it, so it works even when
 * the segment is already fulfilled.
 */
export function attemptToUpgradeSegmentFromBFCache(
  now: number,
  map: CacheMap<SegmentCacheEntry>,
  tree: RouteTree<RSCSegmentData | null>
): FulfilledSegmentCacheEntry | null {
  const newEntry = attemptToFulfillDynamicSegmentFromBFCache(
    now,
    createDetachedSegmentCacheEntry(now),
    tree
  )
  if (newEntry === null) return null
  const upserted = upsertSegmentEntry(
    now,
    map,
    getSegmentVaryPathForRequest(AppStage.Navigation, tree),
    newEntry,
    tree.varyPath
  )
  return upserted !== null && upserted.status === EntryStatus.Fulfilled
    ? upserted
    : null
}

function pingBlockedTasks(entry: {
  blockedTasks: Set<PrefetchTask> | null
}): void {
  const blockedTasks = entry.blockedTasks
  if (blockedTasks !== null) {
    for (const task of blockedTasks) {
      pingPrefetchTask(task)
    }
    entry.blockedTasks = null
  }
}

/**
 * The head's request key on the client. The server's own key for the head,
 * HEAD_REQUEST_KEY, carries no path information: there is only one head per
 * URL, so the server has no need to distinguish parallel pages. On the client
 * the request key is the head's cache identity and what doesRouteStructureMatch
 * compares, so the head takes its page's request key with HEAD_REQUEST_KEY
 * appended — the key the server would have assigned had the head been a
 * segment below the page — and two pages' heads never match. The head varies
 * on the same params as its page, so the rest of its vary path is the page's.
 * The page must be the route's own: a page in a slot retained from another
 * URL (one with a refresh state) belongs to that URL's head. When a route has
 * multiple parallel pages of its own, the first one is used; the keys only
 * differ in route groups and slot names, so any of them works as long as it
 * is always the same one.
 */
/**
 * Returns an equivalent tree with `data: null` at every node, cloning only
 * the subtrees that carry data. Called when a tree is stored in the route
 * cache: route cache entries live indefinitely, so retaining render output
 * there would pin RSC payloads in memory outside the segment cache's eviction
 * control. See the lifecycle note on RouteTree.
 */
function stripDataFromRouteTree(tree: RouteTree<unknown>): RouteTree<null> {
  let clonedSlots: Map<string, RouteTree<null>> | null = null
  const slots = tree.slots
  if (slots !== null) {
    for (const [parallelRouteKey, childTree] of slots) {
      const strippedChild = stripDataFromRouteTree(childTree)
      if (strippedChild !== childTree && clonedSlots === null) {
        // Sound cast: any copied value that isn't overwritten below is one
        // where stripDataFromRouteTree returned the child unchanged, which
        // means that subtree carries no data.
        clonedSlots = new Map(slots) as Map<string, RouteTree<null>>
      }
      if (clonedSlots !== null) {
        clonedSlots.set(parallelRouteKey, strippedChild)
      }
    }
  }
  if (tree.data === null && clonedSlots === null) {
    // Neither this node nor any descendant carries data. Reuse it as-is.
    // This is the common case for trees that never carried render output
    // (e.g. route tree prefetch responses). Sound cast for the same reason.
    return tree as RouteTree<null>
  }
  // Sound cast: clonedSlots is null here only if every child subtree was
  // verified data-free by the loop above.
  const strippedSlots = (clonedSlots ?? slots) as Map<
    string,
    RouteTree<null>
  > | null
  return {
    requestKey: tree.requestKey,
    segment: tree.segment,
    shellVaryPath: tree.shellVaryPath,
    refreshState: tree.refreshState,
    data: null,
    varyPath: tree.varyPath,
    slots: strippedSlots,
    prefetchHints: tree.prefetchHints,
  }
}

export function fulfillRouteCacheEntry(
  now: number,
  entry: PendingRouteCacheEntry,
  root: RootRouteTree<unknown>,
  couldBeIntercepted: boolean,
  canonicalUrl: string,
  renderedSearch: NormalizedSearch,
  supportsPerSegmentPrefetching: boolean
): FulfilledRouteCacheEntry {
  const tree = root.tree
  // TODO(as-any): pre-existing cast, not yet reviewed
  // eslint-disable-next-line @next/internal/no-as-any
  const fulfilledEntry: FulfilledRouteCacheEntry = entry as any
  fulfilledEntry.status = EntryStatus.Fulfilled
  fulfilledEntry.root = createRootRouteTree(
    stripDataFromRouteTree(tree),
    stripDataFromRouteTree(root.head)
  )
  // Route structure is essentially static — it only changes on deploy.
  // Always use the static stale time.
  // NOTE: An exception is rewrites/redirects in middleware or proxy, which can
  // change routes dynamically. We have other strategies for handling those.
  //
  // If the route tree has stale inlining hints (e.g. the initial RSC payload
  // for a build-time static page, generated before collectPrefetchHints ran),
  // immediately expire the entry so it gets re-fetched with correct hints.
  // The segment data itself is still valid — only the route tree (which
  // contains the hint bits) needs to be re-fetched.
  if (tree.prefetchHints & PrefetchHint.InliningHintsStale) {
    fulfilledEntry.staleAt = -1
  } else {
    fulfilledEntry.staleAt = now + STATIC_STALETIME_MS
  }
  fulfilledEntry.couldBeIntercepted = couldBeIntercepted
  fulfilledEntry.canonicalUrl = canonicalUrl
  fulfilledEntry.renderedSearch = renderedSearch
  fulfilledEntry.supportsPerSegmentPrefetching = supportsPerSegmentPrefetching
  pingBlockedTasks(entry)
  return fulfilledEntry
}

export function writeRouteIntoCache(
  now: number,
  pathname: NormalizedPathname,
  search: NormalizedSearch,
  nextUrl: string | null,
  root: RootRouteTree<unknown>,
  couldBeIntercepted: boolean,
  canonicalUrl: string,
  renderedSearch: NormalizedSearch,
  supportsPerSegmentPrefetching: boolean
): FulfilledRouteCacheEntry {
  const pendingEntry = createDetachedRouteCacheEntry()
  const fulfilledEntry = fulfillRouteCacheEntry(
    now,
    pendingEntry,
    root,
    couldBeIntercepted,
    canonicalUrl,
    renderedSearch,
    supportsPerSegmentPrefetching
  )
  const varyPath = getFulfilledRouteVaryPath(
    pathname,
    search,
    nextUrl as NormalizedNextUrl | null,
    couldBeIntercepted
  )
  const isRevalidation = false
  setInCacheMap(routeCacheMap, varyPath, fulfilledEntry, isRevalidation)
  return fulfilledEntry
}

function fulfillSegmentCacheEntry(
  segmentCacheEntry: PendingSegmentCacheEntry,
  rsc: React.ReactNode,
  staleAt: number,
  varyParams: VaryParams | null,
  // Only static (per-segment PPR) responses can be ISR fallbacks; all other
  // callers pass false. Always assigned (even when false) so that re-fulfilling
  // a previously-fallback entry with a concrete response clears the flag and
  // ends the retry loop.
  isUpgradeableISRFallback: boolean,
  // What the payload reports, which replaces the expected values set by
  // upgradeToPendingSegment. See SegmentCacheEntryShared['stage'].
  stage: AppStage,
  completeness: Completeness
): FulfilledSegmentCacheEntry {
  // TODO(as-any): pre-existing cast, not yet reviewed
  // eslint-disable-next-line @next/internal/no-as-any
  const fulfilledEntry: FulfilledSegmentCacheEntry = segmentCacheEntry as any
  fulfilledEntry.status = EntryStatus.Fulfilled
  fulfilledEntry.rsc = rsc
  fulfilledEntry.staleAt = staleAt
  fulfilledEntry.varyParams = varyParams
  fulfilledEntry.isUpgradeableISRFallback = isUpgradeableISRFallback
  fulfilledEntry.stage = stage
  fulfilledEntry.completeness = completeness
  if (
    process.env.NODE_ENV !== 'production' &&
    completeness === Completeness.FullyComplete &&
    stage !== AppStage.Navigation
  ) {
    // See upgradeToPendingSegment.
    console.error(
      'Internal Next.js error: a segment cache entry is fully complete, but ' +
        'not at the navigation stage.'
    )
  }
  // Resolve any listeners that were waiting for this data.
  if (segmentCacheEntry.promise !== null) {
    segmentCacheEntry.promise.resolve(fulfilledEntry)
    // Free the promise for garbage collection.
    fulfilledEntry.promise = null
  }
  pingBlockedTasks(segmentCacheEntry)
  return fulfilledEntry
}

function rejectRouteCacheEntry(
  entry: PendingRouteCacheEntry,
  staleAt: number
): void {
  // TODO(as-any): pre-existing cast, not yet reviewed
  // eslint-disable-next-line @next/internal/no-as-any
  const rejectedEntry: RejectedRouteCacheEntry = entry as any
  rejectedEntry.status = EntryStatus.Rejected
  rejectedEntry.staleAt = staleAt
  pingBlockedTasks(entry)
}

function rejectSegmentCacheEntry(
  entry: PendingSegmentCacheEntry,
  staleAt: number
): void {
  // TODO(as-any): pre-existing cast, not yet reviewed
  // eslint-disable-next-line @next/internal/no-as-any
  const rejectedEntry: RejectedSegmentCacheEntry = entry as any
  rejectedEntry.status = EntryStatus.Rejected
  rejectedEntry.staleAt = staleAt
  if (entry.promise !== null) {
    // NOTE: We don't currently propagate the reason the prefetch was canceled
    // but we could by accepting a `reason` argument.
    entry.promise.resolve(null)
    entry.promise = null
  }
  pingBlockedTasks(entry)
}

function rejectRouteWithBackoff(entry: PendingRouteCacheEntry): null {
  rejectRouteCacheEntry(entry, Date.now() + REJECTION_BACKOFF_MS)
  return null
}

function rejectPendingWithBackoff(
  spawnedEntries: Map<SegmentRequestKey, PendingSegmentCacheEntry>
): null {
  rejectSegmentEntriesIfStillPending(
    spawnedEntries,
    Date.now() + REJECTION_BACKOFF_MS
  )
  return null
}

export async function fetchRouteOnCacheMiss(
  entry: PendingRouteCacheEntry,
  key: RouteCacheKey
): Promise<PrefetchSubtaskResult<null> | null> {
  // This function is allowed to use async/await because it contains the actual
  // fetch that gets issued on a cache miss. Notice it writes the result to the
  // cache entry directly, rather than return data that is then written by
  // the caller.
  const pathname = key.pathname
  const search = key.search
  const nextUrl = key.nextUrl
  const segmentPath = '/_tree' as SegmentRequestKey

  const headers: RequestHeaders = {
    [RSC_HEADER]: '1',
    [NEXT_ROUTER_PREFETCH_HEADER]: NEXT_ROUTER_PREFETCH_STATIC,
    [NEXT_ROUTER_SEGMENT_PREFETCH_HEADER]: segmentPath,
  }
  if (nextUrl !== null) {
    headers[NEXT_URL] = nextUrl
  }

  try {
    // The origin is prepended as a string. `new URL(pathname + search, origin)`
    // would treat the pathname as a relative reference, and one that starts
    // with `//` is scheme-relative: it names another host, not a path with a
    // repeated slash.
    const url = new URL(location.origin + pathname + search)
    let response
    let urlAfterRedirects
    if (isOutputExportMode) {
      // In output: "export" mode, we can't use headers to request a particular
      // segment. Instead, we encode the extra request information into the URL.
      // This is not part of the "public" interface of the app; it's an internal
      // Next.js implementation detail that the app developer should not need to
      // concern themselves with.
      //
      // For example, to request a segment:
      //
      //   Path passed to <Link>:   /path/to/page
      //   Path passed to fetch:    /path/to/page/__next-segments/_tree
      //
      //   (This is not the exact protocol, just an illustration.)
      //
      // Before we do that, though, we need to account for redirects. Even in
      // output: "export" mode, a proxy might redirect the page to a different
      // location, but we shouldn't assume or expect that they also redirect all
      // the segment files, too.
      //
      // To check whether the page is redirected, previously we perform a range
      // request of 64 bytes of the HTML document to check if the target page
      // is part of this app (by checking if build id matches). Only if the target
      // page is part of this app do we determine the final canonical URL.
      //
      // However, as mentioned in https://github.com/vercel/next.js/pull/85903,
      // some popular static hosting providers (like Cloudflare Pages or Render.com)
      // do not support range requests, in the worst case, the entire HTML instead
      // of 64 bytes could be returned, which is wasteful.
      //
      // So instead, we drops the check for build id here, and simply perform
      // a HEAD request to rejects 1xx/4xx/5xx responses, and then determine the
      // final URL after redirects.
      //
      // NOTE: We could embed the route tree into the HTML document, to avoid
      // a second request. We're not doing that currently because it would make
      // the HTML document larger and affect normal page loads.
      const headResponse = await fetch(url, {
        method: 'HEAD',
      })
      if (headResponse.status < 200 || headResponse.status >= 400) {
        // The target page responded w/o a successful status code
        // Could be a WAF serving a 403, or a 5xx from a backend
        //
        // Note that we can't use headResponse.ok here, because
        // Response#ok returns `false` with 3xx responses.
        return rejectRouteWithBackoff(entry)
      }

      urlAfterRedirects = headResponse.redirected
        ? new URL(headResponse.url)
        : url

      response = await fetchPrefetchResponse(
        addSegmentPathToUrlInOutputExportMode(urlAfterRedirects, segmentPath),
        headers
      )
    } else {
      // "Server" mode. We can use request headers instead of the pathname.
      // TODO: The eventual plan is to get rid of our custom request headers and
      // encode everything into the URL, using a similar strategy to the
      // "output: export" block above.
      response = await fetchPrefetchResponse(url, headers)
      urlAfterRedirects =
        response !== null && response.redirected ? new URL(response.url) : url
    }

    if (!response?.body) {
      // Server responded with an error, or with a miss. We should still cache
      // the response, but we can try again after 10 seconds.
      return rejectRouteWithBackoff(entry)
    }

    // TODO: The canonical URL is the href without the origin. I think
    // historically the reason for this is because the initial canonical URL
    // gets passed as a prop to the top-level React component, which means it
    // needs to be computed during SSR. If it were to include the origin, it
    // would need to always be same as location.origin on the client, to prevent
    // a hydration mismatch. To sidestep this complexity, we omit the origin.
    //
    // However, since this is neither a native URL object nor a fully qualified
    // URL string, we need to be careful about how we use it. To prevent subtle
    // mistakes, we should create a special type for it, instead of just string.
    // Or, we should just use a (readonly) URL object instead. The type of the
    // prop that we pass to seed the initial state does not need to be the same
    // type as the state itself.
    const canonicalUrl = createHrefFromUrl(urlAfterRedirects)
    const couldBeIntercepted = !!response.headers
      .get('vary')
      ?.includes(NEXT_URL)

    // Note this doesn't imply PPR is enabled for the route: fully static
    // routes serve from the per-segment cache too. What it does tell us is
    // that per-segment prefetching is supported, which is what the route
    // entry records below.
    const supportsPerSegmentPrefetching = wasServedFromPerSegmentCache(response)

    // Decode the response. Routes that support per-segment prefetching
    // respond from static storage; other routes respond with a live render
    // (see the isRouteTreePrefetchRequest branch in
    // walk-tree-with-flight-router-state). Both are
    // NavigationFlightResponses carrying a buildId and a structure-only
    // transport tree — which is all this flow reads — so one decode path
    // serves both.
    const buffer = await bufferPrefetchResponseBody(response.body)
    setSizeInCacheMap(entry, buffer.byteLength)
    const serverData = await decodeBufferedResponse<NavigationFlightResponse>(
      buffer,
      headers
    )
    const transportData = serverData.t
    if (
      (response.headers.get(NEXT_NAV_DEPLOYMENT_ID_HEADER) ?? serverData.b) !==
        getNavigationBuildId() ||
      transportData === undefined ||
      serverData.n !== undefined
    ) {
      // Either the server build does not match the client (treat as a 404;
      // actual navigation triggers MPA), or the response carries no route tree
      // (e.g. MPA navigation), so there's nothing to cache.
      return rejectRouteWithBackoff(entry)
    }
    // Get the params that were used to render the target page. These may
    // be different from the params in the request URL, if the page
    // was rewritten. The rendered pathname is also used to fill in the param
    // values the server omitted from the response (omitting them keeps the
    // response cacheable across param values).
    const renderedPathname = getRenderedPathname(response)
    const renderedSearch = getRenderedSearch(response)

    // Decode the server-sent tree into the RouteTree format used by the
    // client cache.
    //
    // During this traversal, we accumulate additional data into this
    // "accumulator" object.
    const acc: RouteTreeAccumulator = {
      metadataVaryPath: null,
      treeDivergedFromBase: false,
    }
    const routeTree = decodeTransportTreeIntoRouteTree(
      transportData.t,
      null,
      // The tree is structure-only (no data nodes), so there are no vary
      // params to decode...
      null,
      // ...and no partiality either; the conservative value is never read.
      true,
      renderedPathname,
      renderedSearch,
      acc
    )
    const metadataVaryPath = acc.metadataVaryPath
    if (metadataVaryPath === null) {
      return rejectRouteWithBackoff(entry)
    }

    discoverKnownRoute(
      Date.now(),
      pathname,
      search,
      nextUrl,
      entry,
      {
        tree: routeTree,
        head: createMetadataRouteTree(
          metadataVaryPath,
          routeTree.prefetchHints,
          null
        ),
      },
      couldBeIntercepted,
      canonicalUrl,
      renderedSearch,
      supportsPerSegmentPrefetching,
      false // hasDynamicRewrite
    )

    if (!couldBeIntercepted) {
      // This route will never be intercepted. So we can use this entry for all
      // requests to this route, regardless of the Next-Url header. This works
      // because when reading the cache we always check for a valid
      // non-intercepted entry first.

      // Re-key the entry. The `set` implementation handles removing it from
      // its previous position in the cache. We don't need to do anything to
      // update the LRU, because the entry is already in it.
      // TODO: Treat this as an upsert — should check if an entry already
      // exists at the new keypath, and if so, whether we should keep that
      // one instead.
      const fulfilledVaryPath: RouteVaryPath = getFulfilledRouteVaryPath(
        pathname,
        search,
        nextUrl,
        couldBeIntercepted
      )
      const isRevalidation = false
      setInCacheMap(routeCacheMap, fulfilledVaryPath, entry, isRevalidation)
    }
    // Return a promise that resolves when the network connection closes, so
    // the scheduler can track the number of concurrent network connections.
    // Since prefetch responses are already buffered above, it resolves immediately.
    // TODO: Consider removing the `closed` plumbing for buffered prefetch paths.
    return { value: null, closed: Promise.resolve() }
  } catch (error) {
    // Either the connection itself failed, or something bad happened while
    // decoding the response.
    rejectRouteCacheEntry(entry, getPrefetchErrorStaleAt(error))
    return null
  }
}

// When a static (per-segment PPR) prefetch receives an upgradeable fallback
// shell, the localized retry loop re-issues the same fetch after this delay to
// pick up the concrete version once the server's background regeneration
// finishes.
const FALLBACK_RETRY_DELAY_MS = 2000

// Maximum number of fallback retries per task, to avoid looping indefinitely
// if the server keeps returning a fallback (e.g. misconfiguration).
const MAX_FALLBACK_RETRIES = 3

export async function fetchSegmentPrefetchesUsingStaticRequest(
  task: PrefetchTask,
  route: FulfilledRouteCacheEntry,
  routeKey: RouteCacheKey,
  tree: RouteTree<RSCSegmentData | null>,
  // The pending cache entries this task spawned for the bundle, keyed by
  // segment request key. The response fulfills them when it arrives.
  spawnedEntries: Map<SegmentRequestKey, PendingSegmentCacheEntry>,
  // The stage the bundle's entries were spawned at: the shell, or the whole
  // prerender (Navigation). The request is the same either way. This only
  // controls which payload of the response fulfills the entries.
  stage: AppStage.Shell | AppStage.Navigation
): Promise<PrefetchSubtaskResult<null> | null> {
  // This function is allowed to use async/await because it contains the actual
  // fetch that gets issued on a cache miss. Notice it writes the result to the
  // cache entry directly, rather than return data that is then written by
  // the caller.
  //
  // Segment fetches are non-blocking so we don't need to ping the scheduler
  // on completion.
  let failStaleAt: number | null = null
  try {
    const isUpgradeableISRFallback =
      await fetchAndWritePerSegmentPrefetchResponse(
        task,
        route,
        routeKey,
        tree,
        spawnedEntries,
        stage,
        false
      )
    if (isUpgradeableISRFallback === null) {
      failStaleAt = Date.now() + REJECTION_BACKOFF_MS
    }
  } catch (error) {
    failStaleAt = getPrefetchErrorStaleAt(error)
  }

  if (failStaleAt !== null) {
    markCacheCompleteEntriesAsNeedingRuntime(spawnedEntries)
    rejectSegmentEntriesIfStillPending(spawnedEntries, failStaleAt)
    return null
  }

  return {
    value: null,
    // The response is fully buffered before it's decoded, so the network
    // connection is already closed by the time the fetch returns. See TODO
    // in fetchRouteOnCacheMiss about removing `closed` for buffered
    // prefetch paths.
    closed: Promise.resolve(),
  }
}

/**
 * Sends one segment-bundle prefetch request and writes its response into the
 * cache. The response is decoded in full, and again cut off where the shell
 * ends, if it says where that is. writeResponsePayloadsIntoCache decides
 * which of the two fulfills the spawned entries.
 *
 * Returns whether the response was an upgradeable ISR fallback (the page
 * hadn't been prerendered with these params yet). Returns null if the
 * response isn't usable yet: a server error or miss, no data, or a different
 * build. Nothing is written then, and it's worth retrying. Throws if the
 * connection failed or the response couldn't be decoded. Sending the same
 * request again won't fix that, so callers give up.
 *
 * If the response is an upgradeable fallback, this also starts the task's
 * fallback retry loop, at most once per task. The loop starts before the
 * fallback is written. See the comment where it starts.
 *
 * The retry loop calls this again to resend the same request, with its own
 * pending entries and `discardFallbackResponse`, so a response that's still a
 * fallback isn't written over the one we already have.
 */
async function fetchAndWritePerSegmentPrefetchResponse(
  task: PrefetchTask,
  route: FulfilledRouteCacheEntry,
  routeKey: RouteCacheKey,
  tree: RouteTree<RSCSegmentData | null>,
  spawnedEntries: Map<SegmentRequestKey, PendingSegmentCacheEntry>,
  stage: AppStage.Shell | AppStage.Navigation,
  // When true, a response that is still an upgradeable fallback shell is
  // discarded instead of written (the fallback-retry loop's re-issued
  // requests).
  discardFallbackResponse: boolean
): Promise<boolean | null> {
  // Use the canonical URL to request the segment, not the original URL. These
  // are usually the same, but the canonical URL will be different if the route
  // tree response was redirected. To avoid an extra waterfall on every segment
  // request, we pass the redirected URL instead of the original one.
  //
  // The origin is prepended as a string so that a canonical URL that starts
  // with `//` stays a path; see fetchRouteOnCacheMiss.
  const url = new URL(location.origin + route.canonicalUrl)
  const nextUrl = routeKey.nextUrl

  let normalizedRequestKey: SegmentRequestKey
  if (tree.segment === HEAD_REQUEST_KEY) {
    // The head's request key is its client cache identity; the server only
    // knows the head by its bare marker, which is also the head node's
    // segment (see createMetadataRouteTree).
    normalizedRequestKey = HEAD_REQUEST_KEY
  } else if (tree.requestKey === ROOT_SEGMENT_REQUEST_KEY) {
    // The root segment is a special case. To simplify the server-side
    // handling of these requests, we encode the root segment path as
    // `_index` instead of as an empty string. This should be treated as
    // an implementation detail and not as a stable part of the protocol.
    // It just needs to match the equivalent logic that happens when
    // prerendering the responses. It should not leak outside of Next.js.
    normalizedRequestKey = '/_index' as SegmentRequestKey
  } else {
    normalizedRequestKey = tree.requestKey
  }

  const headers: RequestHeaders = {
    [RSC_HEADER]: '1',
    [NEXT_ROUTER_PREFETCH_HEADER]: NEXT_ROUTER_PREFETCH_STATIC,
    [NEXT_ROUTER_SEGMENT_PREFETCH_HEADER]: normalizedRequestKey,
  }
  if (nextUrl !== null) {
    headers[NEXT_URL] = nextUrl
  }

  const requestUrl = isOutputExportMode
    ? // In output: "export" mode, we need to add the segment path to the URL.
      addSegmentPathToUrlInOutputExportMode(url, normalizedRequestKey)
    : url

  const response = await fetchPrefetchResponse(requestUrl, headers)
  if (!response || !wasServedFromPerSegmentCache(response) || !response.body) {
    return null
  }

  const buffer = await bufferPrefetchResponseBody(response.body)
  const serverResponse = await decodeBufferedResponse<PrefetchFlightResponse>(
    buffer,
    headers
  )

  if (
    serverResponse.t === undefined ||
    (response.headers.get(NEXT_NAV_DEPLOYMENT_ID_HEADER) ??
      serverResponse.b) !== getNavigationBuildId()
  ) {
    return null
  }

  // True if the server served an upgradeable fallback shell (the page hadn't
  // been prerendered with concrete params yet, but the route can be
  // upgraded once the server's background regeneration finishes).
  const isUpgradeableISRFallback = serverResponse.f === true
  if (isUpgradeableISRFallback) {
    if (discardFallbackResponse) {
      // Still a fallback — the server hasn't finished regenerating. Don't
      // write it; the retry loop will re-issue the request.
      return true
    }
    // Drive a localized retry loop to pick up the concrete version once the
    // server's background regeneration finishes. Only the first fallback
    // response per task starts a loop (`fallbackRetryStatus === Empty`);
    // once it leaves Empty, no second loop is started — sibling bundle
    // responses that also got a fallback don't, and neither does a re-hover.
    //
    // The transition to Pending must happen BEFORE the fallback content is
    // written below: fulfilling an entry pings the tasks blocked on it, and
    // a scheduler pass that ran before the transition would observe a
    // fulfilled fallback entry with the retry gate still Empty and spawn a
    // duplicate revalidation request (see isUpgradeableISRFallbackRetry in
    // pingSegmentBundle in scheduler.ts).
    if (task.fallbackRetryStatus === EntryStatus.Empty && !task.isCanceled) {
      task.fallbackRetryStatus = EntryStatus.Pending
      // Fire-and-forget: the loop drives itself via timers and pings the
      // task on success.
      void retryUpgradeableFallbackPrefetch(
        task,
        route,
        routeKey,
        tree,
        spawnedEntries
      )
    }
  }

  // If the response lists where its shell ends, decode the bytes again, cut
  // off there. That gives us the shell: each segment's param-dependent rows
  // come after the cut, so they decode as pending and render as the param
  // fallback. Values like `u` and `isPartial` that resolve after the cut read
  // as pending too, so a runtime data access after the shell doesn't count
  // against the shell.
  //
  // If `a` is missing, the page wasn't staged (see renderSegmentPrefetch), so
  // there's no shell. An unresolved `a` would be a bug, but we treat it the
  // same. The scheduler then skips these segments instead of sending a
  // runtime request. That costs a shell prefetch, but never puts content
  // from after the shell where a shell belongs.
  const stageByteLengths =
    serverResponse.a !== undefined
      ? readFulfilledValue(serverResponse.a, undefined)
      : undefined
  const decodePrefix = async (len: number | undefined) => {
    if (len === undefined) {
      return null
    }
    try {
      return await decodeBufferedResponse<PrefetchFlightResponse>(
        buffer.subarray(0, len),
        headers
      )
    } catch {
      // The truncated prefix couldn't be decoded. Treat it as if absent; the
      // full payload is still usable. (For shell bundles, its entries are
      // rejected, and the scheduler skips them instead of sending a runtime
      // request. See writeResponsePayloadsIntoCache.)
      return null
    }
  }
  // When `stageByteLengths` is empty, the shell ends at the end of the response.
  const shellResponse =
    stageByteLengths === undefined
      ? null
      : stageByteLengths.length === 0
        ? serverResponse
        : await decodePrefix(stageByteLengths[AppStage.Shell])

  // If the response lists where the prefetch stage ends, decode the bytes up
  // to there, just to read `u`. That tells us whether anything up to the end
  // of the prefetch stage read runtime data. If the prefix can't be decoded,
  // we only use the full payload's `u`, as if no offset was listed.
  const prefetchStageNeedsRuntimeRequest = (
    await decodePrefix(stageByteLengths?.[AppStage.Prefetch])
  )?.u

  // The pathname the page was rendered for, derived the same way the route
  // tree fetch derives it (the rewritten-path header when the request was
  // rewritten, the request URL otherwise) so the vary paths computed from
  // this response's decoded tree agree with the ones on the route entry's
  // tree. In output: "export" mode the response URL has the segment filename
  // appended to the pathname, so derive it from the page URL instead
  // (rewrites don't exist on a static host).
  const renderedPathname = isOutputExportMode
    ? getPathnameFromRequestURL(url)
    : getRenderedPathname(response)

  // Write the payloads into the cache. Each payload is decoded like any
  // other server response — a root-anchored tree plus an optional head, with
  // no base overlay (the response covers its own spine) — and written
  // through the same path as a live-render response. Notes on the
  // arguments:
  // - Dynamic segments the server sent without a param value (`k: null`) are
  //   parsed from the rendered pathname, and the rendered search is the one
  //   the route tree was built with, so the decoded tree's vary paths agree
  //   with the ones on the route entry's tree.
  // - The build id was already verified above, so none is passed.
  // - The response-level staleness is only a fallback, for segments that
  //   don't carry their own staleTime (per-segment responses normally
  //   always do).
  // - Response-level partiality is unused for per-segment writes — each
  //   segment (and the head) carries its own partiality via the staged
  //   promise encoding, which the decode reads in preference to the
  //   response-level value — so the conservative value (true) is passed.
  // - The head is keyed at the route's own metadata vary path: the head has
  //   no tree position, so the decode could only derive a vary path for it
  //   from a page node in the payload's own tree. A per-segment response
  //   carries only the spine from the root to the requested segment, so any
  //   response whose terminal isn't a page has no page node to key the head
  //   from; the standalone head response is one such case.
  const now = Date.now()
  const metadataVaryPath = route.root.head.varyPath
  writeResponsePayloadsIntoCache(
    now,
    stage,
    serverResponse,
    shellResponse,
    prefetchStageNeedsRuntimeRequest,
    null,
    // The payloads are root-anchored (no base tree), so there's no
    // prediction to diverge from.
    null,
    renderedPathname,
    route.renderedSearch,
    undefined,
    now + STATIC_STALETIME_MS,
    true,
    metadataVaryPath,
    spawnedEntries,
    buffer.byteLength,
    task.segmentCacheMap
  )
  return isUpgradeableISRFallback
}

/**
 * Reads a stale-at time from the staleTime async iterable of a fully-buffered
 * response — stage decodes, which go through
 * `bufferPrefetchResponseBody`. Drains synchronously via
 * `readFulfilledStaleTimeSeconds` (see decode-server-response). A missing
 * iterable, or a truncated shell decode whose value landed past the
 * boundary, reads as absent and falls back to the static stale time.
 *
 * For the one response kind that isn't buffered when read — a legacy full
 * response — use `resolveStaleAt` instead, since its values aren't
 * materialized synchronously.
 */
function toStaleAt(now: number, staleTimeSeconds: number | null): number {
  return (
    now +
    (staleTimeSeconds !== null && !isNaN(staleTimeSeconds)
      ? getStaleTimeMs(staleTimeSeconds)
      : STATIC_STALETIME_MS)
  )
}

function readFulfilledStaleAt(
  now: number,
  staleTime: AsyncIterable<number> | undefined
): number {
  return toStaleAt(
    now,
    staleTime !== undefined ? readFulfilledStaleTimeSeconds(staleTime) : null
  )
}

/**
 * The localized retry loop for an upgradeable fallback shell. Re-issues the
 * exact same segment-bundle request up to MAX_FALLBACK_RETRIES times,
 * FALLBACK_RETRY_DELAY_MS apart, until the server returns the concrete
 * (upgraded) version. The fetch writes the upgraded response through the
 * same payload writes as the initial fetch, so every slot the initial fetch
 * wrote, including the shell paths, is upgraded. On success the loop pings
 * the task, so the task's *other* fallback segments get re-attempted. If
 * every attempt is still a fallback (or fails), it gives up.
 *
 * Conceptually the whole loop is one request. Until it settles, it's in
 * flight for every segment in the bundle, so it owns a pending entry in each
 * segment's revalidation slot, expecting what a static request returns: the
 * whole prerender. A prefetch that needs more than the fallback waits on
 * those entries instead of sending its own request. The concrete version
 * fulfills them. If the loop gives up, it rejects them, and the prefetch
 * moves on to a runtime request.
 *
 * A loop runs at most once per task, ever (fetchAndWritePerSegmentPrefetchResponse
 * gates on `fallbackRetryStatus === Empty`, set to `Pending` before this runs
 * and never reset to `Empty`). The sleep timer is never `clearTimeout`-ed, so
 * the awaited sleep always settles; the loop simply checks `isCanceled` after
 * waking and bails if the task was canceled in the meantime. On success the
 * status becomes `Fulfilled`; on any non-success exit (exhausted retries,
 * fetch error, or cancel) it becomes `Rejected`.
 */
async function retryUpgradeableFallbackPrefetch(
  task: PrefetchTask,
  route: FulfilledRouteCacheEntry,
  routeKey: RouteCacheKey,
  tree: RouteTree<RSCSegmentData | null>,
  // The entries the initial fetch spawned. The fallback content settles
  // them; the loop only uses their keys.
  spawnedEntries: Map<SegmentRequestKey, PendingSegmentCacheEntry>
): Promise<void> {
  // This runs before the initial fetch writes the fallback, so a prefetch
  // pinged by that write already sees the loop's pending entries.
  const now = Date.now()
  const loopEntries = new Map<SegmentRequestKey, PendingSegmentCacheEntry>()
  const addLoopEntries = (node: RouteTree<unknown>) => {
    if (spawnedEntries.has(node.requestKey)) {
      const revalidatingEntry = readOrCreateRevalidatingSegmentEntry(
        now,
        task.segmentCacheMap,
        getSegmentVaryPathForRequest(AppStage.Navigation, node),
        getStaticSegmentVaryPathForRequest(AppStage.Navigation, node)
      )
      if (revalidatingEntry.status === EntryStatus.Empty) {
        // A pending entry records what we expect the response to be, so other
        // prefetches can wait for it instead of sending their own request. A
        // static response never stops at the prefetch stage, so we expect the
        // navigation stage. When the response arrives, it decides the actual
        // values. Fallbacks are only upgradeable with Partial Prefetching,
        // where a static request is expected to be cache complete.
        loopEntries.set(
          node.requestKey,
          upgradeToPendingSegment(
            revalidatingEntry,
            AppStage.Navigation,
            Completeness.CacheComplete
          )
        )
      }
    }
    if (node.slots !== null) {
      for (const child of node.slots.values()) {
        addLoopEntries(child)
      }
    }
  }
  addLoopEntries(route.root.tree)
  addLoopEntries(route.root.head)

  for (let attempt = 0; attempt < MAX_FALLBACK_RETRIES; attempt++) {
    await new Promise<void>((resolve) =>
      setTimeout(resolve, FALLBACK_RETRY_DELAY_MS)
    )

    if (task.isCanceled) {
      break
    }

    let isUpgradeableISRFallback
    try {
      isUpgradeableISRFallback = await fetchAndWritePerSegmentPrefetchResponse(
        task,
        route,
        routeKey,
        tree,
        loopEntries,
        // The concrete version's full payload fulfills the loop's entries.
        AppStage.Navigation,
        // A response that is still a fallback shell is discarded rather than
        // pointlessly re-written over the identical fallback content the
        // initial fetch already cached. The loop's entries stay pending.
        true
      )
    } catch {
      // A hard failure (connection dropped, or the response couldn't be
      // decoded). Re-issuing the identical request won't fix it, so give up.
      break
    }
    if (task.isCanceled) break
    if (isUpgradeableISRFallback !== false) continue

    // Success: the server returned the concrete (upgraded) version, and the
    // fetch wrote it into the cache. The task's other fallback segments are
    // now allowed to revalidate.
    task.fallbackRetryStatus = EntryStatus.Fulfilled
    pingPrefetchTask(task)
    return
  }

  // The loop finished without success (exhausted its retries, broke out on a
  // fetch error, or the task was canceled). It won't run again for this task.
  task.fallbackRetryStatus = EntryStatus.Rejected
  // A static request that gave up didn't deliver anything we can count on,
  // so its rejected entries keep the weakest value instead of what we hoped
  // for. Then a runtime request isn't held back by them. It's not a failed
  // runtime request, so there's nothing for a runtime request to wait out.
  const staleAt = Date.now() + REJECTION_BACKOFF_MS
  for (const entry of loopEntries.values()) {
    if (entry.status === EntryStatus.Pending) {
      entry.stage = AppStage.Shell
      entry.completeness = Completeness.NeedsRuntime
      rejectSegmentCacheEntry(entry, staleAt)
    }
  }
}

// The runtime version of fetchSegmentPrefetchesUsingStaticRequest. The two
// get their payloads differently. Here it's one runtime request (streamed, for
// legacy full prefetches). There it's a buffered per-segment response that we
// decode twice to get the shell. Both write their payloads the same way
// (writeResponsePayloadsIntoCache).
export async function fetchSegmentPrefetchesUsingRuntimeRequest(
  task: PrefetchTask,
  route: FulfilledRouteCacheEntry,
  // The stage the request asks for.
  stage: AppStage,
  // What we expect the request to return: CacheComplete for a runtime
  // prefetch, FullyComplete for a legacy dynamic one. The spawned entries
  // were created with the same value.
  completeness: Completeness,
  requestTree: FlightRouterState,
  spawnedEntries: Map<SegmentRequestKey, PendingSegmentCacheEntry>
): Promise<PrefetchSubtaskResult<null> | null> {
  const key = task.key
  // The origin is prepended as a string so that a canonical URL that starts
  // with `//` stays a path; see fetchRouteOnCacheMiss.
  const url = new URL(location.origin + route.canonicalUrl)
  const nextUrl = key.nextUrl

  // When the request tree was derived from a predicted route entry, pass the
  // node it was predicted from to the write path so the prediction can be
  // disabled if the server's rendered tree diverges from it. For an entry
  // the server resolved this is null: a divergence from it says nothing
  // about route prediction, and its unfulfilled entries take the usual
  // backoff.
  let dynamicRequestTree: FlightRouterState
  let predictedFrom: KnownRoutePart | null
  if (
    spawnedEntries.size === 1 &&
    spawnedEntries.has(route.root.head.requestKey)
  ) {
    // Only the head is pending, so ask the server for metadata only: it skips
    // the segments and renders just the head. The stub is not derived from
    // the route entry, so divergence from it carries no signal.
    dynamicRequestTree = MetadataOnlyRequestTree
    predictedFrom = null
  } else {
    dynamicRequestTree = requestTree
    predictedFrom = route.predictedFrom
  }

  const headers: RequestHeaders = {
    [RSC_HEADER]: '1',
    [NEXT_ROUTER_STATE_TREE_HEADER]:
      prepareFlightRouterStateForRequest(dynamicRequestTree),
  }
  if (nextUrl !== null) {
    headers[NEXT_URL] = nextUrl
  }
  if (completeness === Completeness.FullyComplete) {
    if (stage === AppStage.Shell) {
      // The legacy loading-boundary prefetch.
      headers[NEXT_ROUTER_PREFETCH_HEADER] = NEXT_ROUTER_PREFETCH_STATIC
    } else {
      // We omit the prefetch header from a legacy full prefetch because it's
      // essentially just a navigation request that happens ahead of time —
      // it should include all the same data in the response.
    }
  } else {
    headers[NEXT_ROUTER_PREFETCH_HEADER] = (
      [
        NEXT_ROUTER_PREFETCH_RUNTIME_SHELL,
        NEXT_ROUTER_PREFETCH_RUNTIME_PREFETCH,
        NEXT_ROUTER_PREFETCH_RUNTIME_NAVIGATION,
      ] as const
    )[stage]
  }

  try {
    const response = await fetchPrefetchResponse(url, headers)
    if (!response?.body) {
      // Server responded with an error, or with a miss. We should still cache
      // the response, but we can try again after 10 seconds.
      return rejectPendingWithBackoff(spawnedEntries)
    }

    const renderedSearch = getRenderedSearch(response)
    if (renderedSearch !== route.renderedSearch) {
      // The search params that were used to render the target page are
      // different from the search params in the request URL. This only happens
      // when there's a dynamic rewrite in between the tree prefetch and the
      // data prefetch.
      // TODO: For now, since this is an edge case, we reject the prefetch, but
      // the proper way to handle this is to evict the stale route tree entry
      // then fill the cache with the new response.
      return rejectPendingWithBackoff(spawnedEntries)
    }

    // Track when the network connection closes. Only meaningful for legacy
    // full prefetches which use incremental streaming. For buffered
    // paths, this is resolved immediately — see TODO in fetchRouteOnCacheMiss.
    const closed = createPromiseWithResolvers<void>()

    // The response's bytes, kept as they're passed to the decoder, so
    // prefixes (like the shell) can be cut from them.
    let responseChunks: Array<Uint8Array> | null = null

    let fulfilledEntries: Array<FulfilledSegmentCacheEntry> | null = null
    let bufferedResponseSize: number | null = null
    let serverDataPromise: Promise<DynamicNavigationFlightResponse>
    if (
      completeness === Completeness.FullyComplete &&
      stage === AppStage.Navigation
    ) {
      // Legacy full prefetches are dynamic responses stored in the prefetch cache.
      // They don't carry vary params or other cache metadata, so there's no
      // need to buffer them. Use the incremental version to allow data to be
      // processed as it arrives. We only keep their bytes with Cached
      // Navigations.
      if (process.env.__NEXT_CACHE_COMPONENTS) {
        responseChunks = []
      }
      const prefetchStream = createIncrementalPrefetchResponseStream(
        response.body,
        closed.resolve,
        function onChunk(chunk, totalBytesReceivedSoFar) {
          if (responseChunks !== null) {
            responseChunks.push(chunk)
          }

          // Incrementally update the size of the cache entry in the LRU.
          // When processing a dynamic response, we don't know how large each
          // individual segment is, so approximate by assigning each segment
          // the average of the total response size.
          if (fulfilledEntries === null) {
            // Haven't received enough data yet to know which segments
            // were included.
            return
          }
          const averageSize = totalBytesReceivedSoFar / fulfilledEntries.length
          for (const entry of fulfilledEntries) {
            setSizeInCacheMap(entry, averageSize)
          }
        }
      )
      serverDataPromise =
        createFromNextReadableStream<DynamicNavigationFlightResponse>(
          prefetchStream,
          headers,
          { allowPartialStream: true }
        )
    } else {
      const buffer = await bufferPrefetchResponseBody(response.body)
      closed.resolve()
      bufferedResponseSize = buffer.byteLength
      responseChunks = [buffer]
      serverDataPromise =
        decodeBufferedResponse<DynamicNavigationFlightResponse>(buffer, headers)
    }

    const serverData = await serverDataPromise

    const now = Date.now()
    const staleAt = await resolveStaleAt(now, serverData.s, response)
    const buildId =
      response.headers.get(NEXT_NAV_DEPLOYMENT_ID_HEADER) ?? serverData.b

    // Cut the shell out of the response, if it has one, and decode up to the
    // end of the prefetch stage, just to read `u`. If that prefix can't be
    // decoded, we only use the full payload's `u`. We can only do this if we
    // kept the response's bytes.
    let shellResponse: DynamicNavigationFlightResponse | null = null
    let prefetchStageResponse: DynamicNavigationFlightResponse | null = null
    if (responseChunks !== null) {
      shellResponse = await resolveStageResponse(
        responseChunks,
        serverData,
        AppStage.Shell,
        headers
      )
      prefetchStageResponse = await resolveStageResponse(
        responseChunks,
        serverData,
        AppStage.Prefetch,
        headers
      )
      // Every prefix has been cut, so stop keeping the response's bytes.
      responseChunks = null
    }

    // Runtime prefetch responses are partial when the server marks the
    // response as '~' (Partial). Legacy dynamic prefetch responses are always
    // complete.
    const isFullResponsePartial =
      completeness === Completeness.CacheComplete && response.isPartial

    let entriesToFulfill: Map<
      SegmentRequestKey,
      PendingSegmentCacheEntry
    > | null = spawnedEntries
    // A rejected `u` row counts as true, the same way the server reads it.
    const fullPayloadReadRuntimeData =
      serverData.u !== undefined &&
      readFulfilledValue(serverData.u, false, /* rejectedValue */ true) === true
    // If we couldn't cut out the prefetch stage, we go by the full payload.
    const prefetchStageReadRuntimeData =
      prefetchStageResponse?.u === undefined ||
      readFulfilledValue(
        prefetchStageResponse.u,
        false,
        /* rejectedValue */ true
      ) === true
    if (
      completeness === Completeness.CacheComplete &&
      fullPayloadReadRuntimeData &&
      (stage === AppStage.Navigation || prefetchStageReadRuntimeData)
    ) {
      // We sent a runtime request, but got back a static prerender that
      // still needs runtime data, for example a stale prerender. A runtime
      // request that comes back short of what it asked for is a failed
      // attempt. We reject the spawned entries, so their backoff limits how
      // often we retry. The payload is still written, but it doesn't replace a
      // rejected entry. A link that asked for the navigation stage can't use a
      // prerender that read runtime data at all, even if its prefetch stage is
      // cache complete.
      rejectSegmentEntriesIfStillPending(
        spawnedEntries,
        now + REJECTION_BACKOFF_MS
      )
      entriesToFulfill = null
    }

    // The stage we expect the request to reach. A runtime prefetch reaches
    // the stage it asks for. A legacy dynamic prefetch reaches the navigation
    // stage.
    const expectedStage =
      completeness === Completeness.FullyComplete ? AppStage.Navigation : stage

    // Aside from writing the data into the cache, this also returns the
    // entries that were fulfilled, so we can streamingly update their sizes
    // in the LRU as more data comes in (legacy full responses, which
    // stream).
    fulfilledEntries = writeResponsePayloadsIntoCache(
      now,
      expectedStage,
      serverData,
      shellResponse,
      prefetchStageResponse?.u,
      dynamicRequestTree,
      predictedFrom,
      // Navigation responses always include the param values in the tree, so
      // there's no pathname to parse them from (nor a need to).
      null,
      renderedSearch,
      buildId,
      staleAt,
      isFullResponsePartial,
      null,
      entriesToFulfill,
      bufferedResponseSize,
      task.segmentCacheMap
    )

    // Return a promise that resolves when the network connection closes, so
    // the scheduler can track the number of concurrent network connections.
    return { value: null, closed: closed.promise }
  } catch (error) {
    rejectSegmentEntriesIfStillPending(
      spawnedEntries,
      getPrefetchErrorStaleAt(error)
    )
    return null
  }
}

// A static request that failed delivered nothing, so it mustn't hold back a
// runtime request that could deliver more. Only Partial Prefetching expects a
// static request to be cache complete, and only there can a runtime request
// follow.
function markCacheCompleteEntriesAsNeedingRuntime(
  entries: Map<SegmentRequestKey, SegmentCacheEntry>
): void {
  for (const entry of entries.values()) {
    if (
      entry.status === EntryStatus.Pending &&
      entry.completeness === Completeness.CacheComplete
    ) {
      entry.completeness = Completeness.NeedsRuntime
    }
  }
}

function rejectSegmentEntriesIfStillPending(
  entries: Map<SegmentRequestKey, SegmentCacheEntry>,
  staleAt: number
): void {
  for (const entry of entries.values()) {
    if (entry.status === EntryStatus.Pending) {
      rejectSegmentCacheEntry(entry, staleAt)
    }
  }
}

/**
 * Writes a prefetch response's payloads into the cache: the full payload,
 * plus its shell payload when the response carries one. This is the write
 * orchestration shared by the prefetch response kinds — per-segment
 * static responses (fetchAndWritePerSegmentPrefetchResponse) and
 * live-render responses (fetchSegmentPrefetchesUsingRuntimeRequest, and the
 * prefetch response a navigation carries, via
 * bufferAndWriteNavigationResponse)
 * — which differ in how they obtain their payloads but not in what must
 * happen to them.
 *
 * Returns the entries the fulfilling payload's write produced content into
 * (so the streaming caller can keep updating their LRU sizes as bytes
 * arrive), or null if nothing entered the cache.
 */
function writeResponsePayloadsIntoCache(
  now: number,
  // The stage we expect the request to reach. We use it to pick which payload
  // fulfills the spawned entries. It's also the stage a live render's full
  // payload reached, since the response doesn't say.
  expectedStage: AppStage,
  fullPayload: NavigationFlightResponse,
  // The response's shell payload: null (the response carries no shell),
  // `fullPayload` itself (the shell IS the full response), or a distinct
  // stage decode truncated at the shell byte boundary.
  shellPayload: NavigationFlightResponse | null,
  // The response's `u` as of the end of the prefetch stage. Only the full
  // payload's write uses it. See writeServerResponseIntoCache.
  prefetchStageNeedsRuntimeRequest: NavigationFlightResponse['u'],
  // The next five are threaded through to every write; see
  // writeServerResponseIntoCache for their meaning.
  baseTree: FlightRouterState | null,
  predictedFrom: KnownRoutePart | null,
  renderedPathname: string | null,
  renderedSearch: string,
  buildId: string | undefined,
  // Response-level staleness of the full payload. The shell payload's own
  // staleness is read off the shell decode below (a shell payload is always
  // fully buffered).
  staleAt: number,
  // Whether anything in the full payload is not fully resolved (dynamic or
  // runtime holes, anything suspended). Shell payload writes don't use it,
  // because a shell is always partial. (Per-segment payloads say which nodes
  // are partial, and ignore this value.)
  isFullResponsePartial: boolean,
  metadataVaryPath: VaryPath | null,
  // The pending entries this response fulfills. Null when the caller owns
  // none (the embedded runtime prefetch stream), in which case every write
  // is a detached upsert.
  spawnedEntries: Map<SegmentRequestKey, PendingSegmentCacheEntry> | null,
  // The response's size in bytes, distributed across the entries the
  // fulfilling payload's write produced; null when unknown (streamed legacy
  // full responses — the caller sizes those incrementally as bytes
  // arrive instead).
  responseByteLength: number | null,
  // The map the work that spawned this response's request is bound to. See
  // writeServerResponseIntoCache.
  map: CacheMap<SegmentCacheEntry>
): Array<FulfilledSegmentCacheEntry> | null {
  // The stage the full payload reached. A static prerender (the payload has
  // `u`) renders through the navigation stage. A live render reaches the
  // stage it was asked for.
  const fullStage =
    fullPayload.u !== undefined ? AppStage.Navigation : expectedStage

  const write = (
    s: AppStage,
    p: NavigationFlightResponse,
    u: NavigationFlightResponse['u'],
    sAt: number,
    partial: boolean,
    spawned: Map<SegmentRequestKey, PendingSegmentCacheEntry> | null
  ) =>
    writeServerResponseIntoCache(
      now,
      s,
      p,
      u,
      baseTree,
      predictedFrom,
      renderedPathname,
      renderedSearch,
      buildId,
      sAt,
      partial,
      metadataVaryPath,
      spawned,
      map
    )

  const isShellExpected = expectedStage === AppStage.Shell
  const hasSeparateShell = shellPayload !== null && shellPayload !== fullPayload
  const fullEntries = write(
    fullStage,
    fullPayload,
    prefetchStageNeedsRuntimeRequest,
    staleAt,
    isFullResponsePartial,
    isShellExpected && (shellPayload === null || hasSeparateShell)
      ? null
      : spawnedEntries
  )

  let fulfilledEntries: Array<FulfilledSegmentCacheEntry> | null
  if (shellPayload === null && isShellExpected) {
    // We asked for a shell, but got a response without one. Either it
    // didn't list where its stages end (a bug in Next.js), or the shell
    // prefix couldn't be decoded. The full payload is still useful (already
    // written above), so reject the spawned entries so the task isn't stuck
    // waiting on them.
    if (spawnedEntries !== null) {
      rejectSegmentEntriesIfStillPending(
        spawnedEntries,
        now + REJECTION_BACKOFF_MS
      )
    }
    return null
  } else if (hasSeparateShell) {
    // The shell is a strict prefix of the response. The full payload was
    // written first so precedence checks and shadow eviction compare against
    // the fresh concrete entry. Write the shell payload as well.
    const shellEntries = write(
      AppStage.Shell,
      shellPayload,
      undefined,
      // The shell payload carries its own staleness, independent of the
      // full payload's. Shell decodes are fully buffered, so it's read
      // synchronously; when absent (per-segment responses carry staleTime
      // per node instead) this falls back to the same static stale time the
      // per-segment writes use as their response-level fallback.
      readFulfilledStaleAt(now, shellPayload.s),
      // A shell payload is a strict subset of the full response, so it does
      // not represent the entire UI of the target page — it's partial
      // by construction.
      true,
      isShellExpected ? spawnedEntries : null
    )
    fulfilledEntries = isShellExpected ? shellEntries : fullEntries
  } else {
    fulfilledEntries = fullEntries
  }

  // Entries created by a detached write aren't sized: one wire response is
  // only charged to the LRU once, to the entries it fulfilled.
  if (
    responseByteLength !== null &&
    fulfilledEntries !== null &&
    fulfilledEntries.length > 0
  ) {
    const averageSize = responseByteLength / fulfilledEntries.length
    for (const entry of fulfilledEntries) {
      setSizeInCacheMap(entry, averageSize)
    }
  }
  return fulfilledEntries
}

/**
 * What a static request returns, in each mode. Without Cache Components
 * there's no runtime data, so the prerender has everything. With Cache
 * Components but without Partial Prefetching, we always treat it as needing
 * runtime data. With Partial Prefetching, we only send a static request when
 * the build says the prerender didn't read runtime data, so we expect it to be
 * cache complete, and the write reads `u` to find out. The scheduler uses this
 * for what it expects, and writeServerResponseIntoCache for what it records.
 */
export function getStaticRequestCompleteness<TData>(
  rootTree: RouteTree<TData>
): Completeness {
  if (!process.env.__NEXT_CACHE_COMPONENTS) {
    return Completeness.FullyComplete
  }
  if (
    (rootTree.prefetchHints & PrefetchHint.SubtreeHasPartialPrefetching) ===
    0
  ) {
    return Completeness.NeedsRuntime
  }
  return Completeness.CacheComplete
}

/**
 * Writes a decoded server response into the segment cache: decodes the
 * response's transport tree into a RouteTree — overlaid on `baseTree` when
 * the response is an overlay over existing client state, root-anchored when
 * it covers its own spine (per-segment prefetch payloads) — then writes
 * every rendered segment, plus the head, into the cache. Fulfills the
 * entries in `spawnedEntries` that the response covers; rejects the rest, so
 * a task blocked on them isn't stranded. Returns the entries the write
 * produced content into — fulfilled spawned entries plus installed detached
 * upserts — for LRU size accounting, or null if nothing entered the cache.
 *
 * Serves every response kind: live-render prefetch responses (runtime
 * prefetches, and legacy full and loading-boundary prefetches outside
 * Partial Prefetching), prerender stage decodes (shell-stage
 * extraction, cached navigations, the initial payload), embedded runtime
 * prefetch streams, and the payloads of per-segment prefetch responses.
 */
function writeServerResponseIntoCache(
  now: number,
  // The stage the payload reached: Navigation for a static full payload,
  // Shell for a shell payload. A live render's response doesn't say what
  // stage it reached, so for its full payload this is the stage we expected
  // the request to reach. It's the only input here that doesn't come from
  // the response.
  stage: AppStage,
  // The decoded response payload to write. For a per-segment prefetch
  // response this is one of its payloads: the full response, or the
  // truncated shell decode.
  response: NavigationFlightResponse,
  // The response's `u` as of the end of the prefetch stage, if the response
  // lists where that is (see the `a` field). Undefined otherwise.
  prefetchStageNeedsRuntimeRequest: NavigationFlightResponse['u'],
  // The base router state the response overlays. Null when the response's
  // tree is root-anchored (per-segment prefetch payloads).
  baseTree: FlightRouterState | null,
  // Non-null when `baseTree` was predicted: the node in the known route tree
  // whose pattern it was predicted from (see matchKnownRoute). The
  // prediction assumes the URL's rewrite (if any) behaves statically; if the
  // server's rendered tree diverges from the base, that prediction failed —
  // the rewrite behaves dynamically, so the params baked into the request
  // are wrong. The node is marked so the shape is never predicted again, and
  // the entries that could not be fulfilled are rejected with immediate
  // expiration so the task retries right away — against the server-resolved
  // route this time. The response data is still written into the cache: it's
  // real data keyed by what the server actually rendered, useful regardless
  // of whether the prediction matched.
  predictedFrom: KnownRoutePart | null,
  // The pathname the response was rendered for, used to resolve dynamic
  // segments the server sent without a param value (`k: null`). Null for
  // responses that always carry concrete values (navigation responses).
  renderedPathname: string | null,
  renderedSearch: string,
  buildId: string | undefined,
  // Response-level staleness; a segment (or the head) with its own
  // staleTime overrides it.
  staleAt: number,
  // Whether anything in the response is not fully resolved: dynamic holes, runtime holes, anything suspended.
  // Threaded into the decode, where each segment's (and the head's)
  // partiality is resolved from it and the wire form (see
  // createNavigationSeed). Per-segment prefetch responses encode
  // partiality per node, so their writes pass the conservative value
  // (true), which is never read.
  isResponsePartial: boolean,
  // Where to key the head; see createNavigationSeed.
  metadataVaryPath: VaryPath | null,
  spawnedEntries: Map<SegmentRequestKey, PendingSegmentCacheEntry> | null,
  // The map the work that spawned this response's request is bound to: the
  // spawning task's `PrefetchTask.segmentCacheMap` for prefetches, the
  // navigation's map for navigation-side writes. Binding the write to the
  // requesting work means a response that lands after a testing-lock scope
  // boundary still writes into the map its entries live in.
  map: CacheMap<SegmentCacheEntry>
): Array<FulfilledSegmentCacheEntry> | null {
  // Which layer owns the buildId check differs by flow. The route and
  // segment fetch layers check it themselves (see fetchRouteOnCacheMiss and
  // fetchAndWritePerSegmentPrefetchResponse) because they need the early-out
  // before side effects this layer can't undo — starting the fallback-retry
  // loop, writing the second (shell) payload — and then pass no buildId
  // here. This check owns it for the flows that don't: live-render prefetch
  // responses and complete prerenders written from navigations, which pass
  // their buildId through.
  const transportData = response.t
  if (
    (buildId && buildId !== getNavigationBuildId()) ||
    transportData === undefined
  ) {
    if (spawnedEntries !== null) {
      rejectSegmentEntriesIfStillPending(
        spawnedEntries,
        now + REJECTION_BACKOFF_MS
      )
    }
    return null
  }

  const navigationSeed = createNavigationSeed(
    now,
    baseTree,
    transportData,
    // Root params are emitted once at the top level of the response; the
    // decode unions them into the head's and each segment's own set. For
    // per-segment prefetch responses this must be read from the payload
    // being written: a truncated shell decode rewinds the response's
    // late-resolving values to the shell stage.
    response.r ?? null,
    // The decode resolves each segment's partiality from this and the wire:
    // boolean-form nodes resolve to this response-level value; staged
    // (promise-form) nodes encode partiality per node and ignore it.
    isResponsePartial,
    renderedPathname,
    renderedSearch,
    metadataVaryPath,
    // Only navigations consume the seed's dynamicStaleAt; cache writes pass
    // unknown to use the default.
    UnknownDynamicStaleTime
  )

  const treeDivergedFromPrediction =
    predictedFrom !== null && navigationSeed.treeDivergedFromBase
  if (treeDivergedFromPrediction) {
    predictedFrom.hasDynamicRewrite = true
  }

  // Only static (per-segment) responses can be ISR fallbacks (`f`).
  const isUpgradeableISRFallback = response.f === true

  // The payload's completeness, which every segment that's still partial
  // records. With Cache Components, a live render (no `u`) has everything
  // except dynamic holes, which prefetches never fill. A static prerender
  // records what a static request returns. If that's cache complete, `u`
  // says how far: we record the payload at the deepest stage that didn't
  // read runtime data. We check the payload's own stage first, then the
  // prefetch stage. If neither works, it needs a runtime request.
  let payloadStage = stage
  let payloadCompleteness: Completeness
  if (process.env.__NEXT_CACHE_COMPONENTS && response.u === undefined) {
    payloadCompleteness = Completeness.CacheComplete
  } else {
    payloadCompleteness = getStaticRequestCompleteness(navigationSeed.root.tree)
    // `u` comes from this payload's own decode, so a shell decode doesn't
    // count a runtime data access after the shell. A rejected row counts as
    // true, the same way the server reads it.
    const payloadReadRuntimeData =
      response.u !== undefined &&
      readFulfilledValue(response.u, false, /* rejectedValue */ true) === true
    if (
      payloadCompleteness === Completeness.CacheComplete &&
      payloadReadRuntimeData
    ) {
      // If we couldn't cut out the prefetch stage, we go by the full payload.
      const prefetchStageReadRuntimeData =
        prefetchStageNeedsRuntimeRequest === undefined ||
        readFulfilledValue(
          prefetchStageNeedsRuntimeRequest,
          false,
          /* rejectedValue */ true
        ) === true
      if (!prefetchStageReadRuntimeData) {
        // The payload has content past the prefetch stage, but we record it
        // as the prefetch stage anyway. That way a link that only needs the
        // prefetch stage stops here, and a link that needs more sends a
        // runtime request.
        payloadStage = AppStage.Prefetch
      } else {
        payloadCompleteness = Completeness.NeedsRuntime
      }
    }
  }

  // The route tree carries the render output of every segment the response
  // included, and the head is a one-node tree following the same stale-time
  // and partiality rules (resolved during createNavigationSeed), so traversing
  // both writes everything into the cache.
  const writtenEntries: Array<FulfilledSegmentCacheEntry> = []
  const needsRuntimeRequest = response.u

  function writeTree(tree: RouteTree<RSCSegmentData | null>) {
    const data = tree.data
    if (data !== null && data.rsc !== null) {
      const entryStaleAt =
        data.staleTimeSeconds !== null
          ? now + getStaleTimeMs(data.staleTimeSeconds)
          : staleAt
      const recordedCompleteness = data.isPartial
        ? payloadCompleteness
        : Completeness.FullyComplete
      const recordedStage =
        recordedCompleteness === Completeness.FullyComplete
          ? AppStage.Navigation
          : payloadStage

      let fulfilledVaryPath: VaryPath | null = null
      let recordedVaryParams: VaryParams | null = null
      if (process.env.__NEXT_VARY_PARAMS && data.varyParams !== null) {
        let varyParams = readVaryParams(data.varyParams)
        if (varyParams !== null) {
          if (
            payloadStage === AppStage.Shell &&
            needsRuntimeRequest === undefined &&
            varyParams.has(SEARCH_PARAMS_VARY_ID)
          ) {
            varyParams = new Set(varyParams)
            varyParams.delete(SEARCH_PARAMS_VARY_ID)
            recordedVaryParams = createVaryParams(varyParams)
          } else {
            recordedVaryParams = data.varyParams
          }
          fulfilledVaryPath = getFulfilledSegmentVaryPath(
            tree.varyPath,
            varyParams
          )
        }
      }

      const canonicalVaryPath =
        fulfilledVaryPath ??
        (needsRuntimeRequest !== undefined
          ? getStaticSegmentVaryPathForRequest(payloadStage, tree)
          : getSegmentVaryPathForRequest(payloadStage, tree))

      const ownedEntry = spawnedEntries?.get(tree.requestKey)
      const isOwned =
        ownedEntry !== undefined && ownedEntry.status === EntryStatus.Pending
      const fulfilledEntry = fulfillSegmentCacheEntry(
        isOwned
          ? ownedEntry
          : upgradeToPendingSegment(
              createDetachedSegmentCacheEntry(now),
              recordedStage,
              recordedCompleteness
            ),
        data.rsc,
        entryStaleAt,
        recordedVaryParams,
        isUpgradeableISRFallback,
        recordedStage,
        recordedCompleteness
      )
      if (
        upsertSegmentEntry(
          now,
          map,
          canonicalVaryPath,
          fulfilledEntry,
          tree.varyPath
        ) !== null ||
        isOwned
      ) {
        writtenEntries.push(fulfilledEntry)
      }
    }

    if (tree.slots !== null) {
      for (const childTree of tree.slots.values()) {
        writeTree(childTree)
      }
    }
  }

  writeTree(navigationSeed.root.tree)
  writeTree(navigationSeed.root.head)
  if (spawnedEntries !== null) {
    rejectSegmentEntriesIfStillPending(
      spawnedEntries,
      treeDivergedFromPrediction ? -1 : now + REJECTION_BACKOFF_MS
    )
  }
  return writtenEntries.length > 0 ? writtenEntries : null
}

async function fetchPrefetchResponse(
  url: URL,
  headers: RequestHeaders
): Promise<RSCResponse | null> {
  const fetchPriority = 'low'
  const response = await createFetch(url, headers, fetchPriority)
  if (!response.ok) {
    return null
  }

  // Check the content type
  if (isOutputExportMode) {
    // In output: "export" mode, we relaxed about the content type, since it's
    // not Next.js that's serving the response. If the status is OK, assume the
    // response is valid. If it's not a valid response, the Flight client won't
    // be able to decode it, and we'll treat it as a miss.
  } else {
    const contentType = response.headers.get('content-type')
    const isFlightResponse =
      contentType && contentType.startsWith(RSC_CONTENT_TYPE_HEADER)
    if (!isFlightResponse) {
      return null
    }
  }
  return response
}

/**
 * Whether the response was served from the per-segment-capable static
 * prerender, rather than the old prefetching flow. If this fails, it implies
 * that PPR is disabled on the route.
 */
function wasServedFromPerSegmentCache(response: RSCResponse): boolean {
  return (
    response.headers.get(NEXT_DID_POSTPONE_HEADER) === '2' ||
    // In output: "export" mode, we can't rely on response headers. But if we
    // receive a well-formed response, we can assume it's a static response,
    // because all data is static in this mode.
    isOutputExportMode
  )
}

/**
 * Reads a prefetch response body to completion and returns the bytes as a
 * single contiguous buffer.
 *
 * Buffering the entire response before passing it to the Flight client
 * ensures that when Flight processes the stream, all model data is available
 * synchronously. This is what makes the decode boundary's thenable-status
 * reads (vary params, isPartial, staleTime — see decode-server-response)
 * sound: if data arrived in multiple network chunks, the thenables might not
 * yet be fulfilled. (`decodeBufferedResponse` performs the matching
 * single-chunk decode.)
 *
 * TODO: There are too many intermediate stream transformations in the
 * prefetch response pipeline (e.g. stripIsPartialByte, this function).
 * These could all be consolidated into a single transformation. Refactor
 * once the cached navigations experiment lands.
 */
export async function bufferPrefetchResponseBody(
  body: ReadableStream<Uint8Array>
): Promise<Uint8Array> {
  // Read the response from the network.
  const reader = body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    chunks.push(value)
    size += value.byteLength
  }
  // Concatenate into a single chunk so that Flight's processBinaryChunk
  // processes all rows synchronously in one call. Multiple chunks would not
  // be sufficient: even though reader.read() resolves as a microtask for
  // already-enqueued data, the `await` continuation from
  // createFromReadableStream can interleave between chunks. If the root
  // model row isn't the first row (e.g. outlined values come first), the
  // PromiseResolveThenableJob from `await` can cause the root to initialize
  // eagerly, scheduling the continuation before remaining chunks (including
  // promise value rows) are processed. A single chunk avoids this.
  if (chunks.length === 1) return chunks[0]
  const buffer = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    buffer.set(chunk, offset)
    offset += chunk.byteLength
  }
  return buffer
}

/**
 * Creates a streaming (non-buffered) prefetch response stream for legacy
 * full prefetches. These are essentially dynamic responses that get stored in the
 * prefetch cache — they don't carry vary params or other cache metadata that
 * requires synchronous thenable resolution, so there's no need to buffer them.
 * They should continue to stream so consumers can process data as it arrives.
 */
function createIncrementalPrefetchResponseStream(
  originalFlightStream: ReadableStream<Uint8Array>,
  onStreamClose: () => void,
  onChunk: (chunk: Uint8Array, totalByteLength: number) => void
): ReadableStream<Uint8Array> {
  // Each chunk is passed to the caller along with the total byte length so
  // far, so it can incrementally update the size of the cache entry in the LRU.
  let totalByteLength = 0
  const reader = originalFlightStream.getReader()
  return new ReadableStream({
    async pull(controller) {
      while (true) {
        const { done, value } = await reader.read()
        if (!done) {
          // Pass to the target stream and keep consuming the Flight response
          // from the server.
          controller.enqueue(value)

          totalByteLength += value.byteLength
          onChunk(value, totalByteLength)
          continue
        }
        controller.close()
        onStreamClose()
        return
      }
    },
  })
}

function addSegmentPathToUrlInOutputExportMode(
  url: URL,
  segmentPath: SegmentRequestKey
): URL {
  if (isOutputExportMode) {
    // In output: "export" mode, we cannot use a header to encode the segment
    // path. Instead, we append it to the end of the pathname.
    const staticUrl = new URL(url)
    const routeDir = staticUrl.pathname.endsWith('/')
      ? staticUrl.pathname.slice(0, -1)
      : staticUrl.pathname
    const staticExportFilename =
      convertSegmentPathToStaticExportFilename(segmentPath)
    staticUrl.pathname = `${routeDir}/${staticExportFilename}`
    return staticUrl
  }
  return url
}

export async function resolveStaleAt(
  now: number,
  staleTimeIterable: AsyncIterable<number> | undefined,
  response?: RSCResponse
): Promise<number> {
  if (staleTimeIterable !== undefined) {
    let staleTimeSeconds: number | undefined
    for await (const value of staleTimeIterable) {
      staleTimeSeconds = value
    }
    if (staleTimeSeconds !== undefined) {
      return toStaleAt(now, staleTimeSeconds)
    }
  }
  return toStaleAt(
    now,
    response !== undefined
      ? parseInt(response.headers.get(NEXT_ROUTER_STALE_TIME_HEADER) ?? '', 10)
      : null
  )
}

/**
 * Waits for the prefetch response that a navigation response, or the initial
 * RSC payload, carries to finish arriving, then writes it into the segment
 * cache, so later navigations can be served from the cache. A response
 * carries at most one: an embedded runtime prefetch stream (`p`), from a live
 * render, or the response itself, when it's a complete prerender. Either way,
 * the full payload and its shell (when it has one) are written like any other
 * prefetch response. This flow owns no pending entries, so every write is a
 * detached upsert.
 */
export async function bufferAndWriteNavigationResponse(
  now: number,
  response: NavigationFlightResponse,
  // Whether the response is partial. With Cached Navigations, a response that
  // isn't partial is a complete prerender, which is itself a prefetch response.
  // TODO: Temporary. Navigations read this from the response's partial marker,
  // and the initial payload infers it from `u`. Once the response says
  // directly whether it's a complete prerender, read that here instead.
  isResponsePartial: boolean,
  // The response's bytes, when they were kept, so a shell can be cut from
  // them. Null otherwise.
  responseChunks: Array<Uint8Array> | null,
  baseTree: FlightRouterState,
  renderedSearch: string,
  // The map the work that spawned this response's request is bound to. See
  // writeServerResponseIntoCache.
  map: CacheMap<SegmentCacheEntry>
): Promise<void> {
  let prefetchResponse: NavigationFlightResponse
  let shellResponse: NavigationFlightResponse | null
  let prefetchStageNeedsRuntimeRequest: NavigationFlightResponse['u'] =
    undefined
  let staleAt: number
  let isPartial: boolean
  if (response.p != null) {
    const stripped = await stripIsPartialByte(response.p)
    const buffer = await bufferPrefetchResponseBody(stripped.stream)
    prefetchResponse = await decodeBufferedResponse<NavigationFlightResponse>(
      buffer,
      undefined
    )
    isPartial = stripped.isPartial
    // The stream is fully buffered, so we can read its stale time and stage
    // byte lengths synchronously. If we can't read the stage byte lengths (an
    // aborted render errors them, and a cut-off stream leaves them pending),
    // we treat it as having no shell, and still write the full payload.
    staleAt = readFulfilledStaleAt(now, prefetchResponse.s)
    const stageByteLengths =
      prefetchResponse.a !== undefined
        ? readFulfilledValue(prefetchResponse.a, undefined)
        : undefined
    if (stageByteLengths === undefined) {
      shellResponse = null
    } else if (stageByteLengths.length === 0) {
      // The shell is the full response.
      shellResponse = prefetchResponse
    } else {
      shellResponse = await decodeResponsePrefix<NavigationFlightResponse>(
        [buffer],
        stageByteLengths[AppStage.Shell],
        undefined
      )
    }
  } else if (process.env.__NEXT_CACHE_COMPONENTS && !isResponsePartial) {
    prefetchResponse = response
    isPartial = false
    staleAt = await resolveStaleAt(now, response.s)
    if (responseChunks !== null) {
      shellResponse = await resolveStageResponse(
        responseChunks,
        response,
        AppStage.Shell,
        undefined
      )
      // Decode up to the end of the prefetch stage, just to read `u`. If the
      // prefix can't be decoded, we only use the full payload's `u`.
      const prefetchStageResponse = await resolveStageResponse(
        responseChunks,
        response,
        AppStage.Prefetch,
        undefined
      )
      prefetchStageNeedsRuntimeRequest = prefetchStageResponse?.u
    } else {
      shellResponse = null
    }
  } else {
    return
  }

  writeResponsePayloadsIntoCache(
    now,
    // Every prefetch response a navigation carries renders through the
    // navigation stage.
    AppStage.Navigation,
    prefetchResponse,
    shellResponse,
    prefetchStageNeedsRuntimeRequest,
    baseTree,
    // The base tree is the navigation's current tree, not a prediction;
    // divergence from it carries no signal.
    null,
    // Navigation responses always include the param values in the tree, so
    // there's no pathname to parse them from (nor a need to).
    null,
    renderedSearch,
    // A navigation to a different build is an MPA navigation, so there's no
    // build to check.
    undefined,
    staleAt,
    isPartial,
    null,
    // This flow owns no pending entries; every write is a detached upsert.
    null,
    // Detached writes aren't sized; see writeResponsePayloadsIntoCache.
    null,
    map
  )
}

/**
 * Returns a prerender response as it was at the end of the given stage.
 *
 * - If the response has no `a`, it wasn't staged, so we can't cut out the
 *   stage. Returns null.
 * - If `a` doesn't list the stage, the stage ends at the end of the response.
 *   Returns `flightResponse` itself (callers compare by reference).
 * - Otherwise, decodes the response's bytes up to the stage's offset (see
 *   `decodeResponsePrefix`).
 */
async function resolveStageResponse<
  T extends NavigationFlightResponse | InitialRSCPayload,
>(
  chunks: Array<Uint8Array>,
  flightResponse: T,
  stage: AppStage.Shell | AppStage.Prefetch,
  headers: RequestHeaders | undefined
): Promise<T | null> {
  if (flightResponse.a === undefined) {
    // The render wasn't staged.
    return null
  }

  const stageByteLengths = await flightResponse.a
  const stageByteLength: number | undefined = stageByteLengths[stage]
  if (stageByteLength === undefined) {
    // The stage is the whole response. Return the response itself instead of
    // null, so callers can tell this apart from "the stage can't be cut".
    // They check by reference. The per-segment prefetch fetch does the same
    // (see fetchAndWritePerSegmentPrefetchResponse).
    return flightResponse
  }

  return decodeResponsePrefix<T>(chunks, stageByteLength, headers)
}
