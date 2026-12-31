import type { FlightRouterState } from '../../shared/lib/app-router-types'
import type { CacheNode } from '../../shared/lib/app-router-types'
import type { ScrollRef } from '../../shared/lib/app-router-types'
import { PrefetchHint } from '../../shared/lib/app-router-types'
import {
  DEFAULT_SEGMENT_KEY,
  NOT_FOUND_SEGMENT_KEY,
} from '../../shared/lib/segment'
import { HEAD_REQUEST_KEY } from '../../shared/lib/segment-cache/segment-value-encoding'
import { createHrefFromUrl } from './router-reducer/create-href-from-url'
import { fetchServerResponse } from './router-reducer/fetch-server-response'
import { dispatchAppRouterAction } from './use-action-queue'
import {
  RouterActionType,
  type ServerPatchAction,
} from './router-reducer/router-reducer-types'
import { isNavigatingToNewRootLayout } from './router-reducer/is-navigating-to-new-root-layout'
import { getLastCommittedTree } from './router-reducer/reducers/committed-state'
import {
  createNavigationSeed,
  type NavigationSeed,
} from './segment-cache/decode-server-response'
import {
  segmentCacheMap,
  type SegmentCacheEntry,
  type RouteTree,
  type RootRouteTree,
  type RSCSegmentData,
  type RefreshState,
  type FulfilledRouteCacheEntry,
  rebaseInactiveRouteTree,
  doesRouteStructureMatch,
  readSegmentCacheEntryForNavigation,
  waitForSegmentCacheEntry,
  invalidateRouteCacheEntries,
  bufferAndWriteNavigationResponse,
  EntryStatus,
  MetadataOnlyRequestTree,
} from './segment-cache/cache'
import { discoverKnownRoute } from './segment-cache/optimistic-routes'
import { Completeness } from './segment-cache/types'
import type { NormalizedSearch } from './segment-cache/cache-key'
import type { CacheMap } from './segment-cache/cache-map'
import {
  compareParams,
  ParamsChange,
  didReadChangedParam,
} from './segment-cache/vary-path'
import {
  readFromBFCache,
  readFromBFCacheDuringRegularNavigation,
  readFromBFCacheSincePreparedAt,
  writeToBFCache,
  updateBFCacheEntryFromDynamicResponse,
  computeDynamicStaleAt,
  type BFCacheEntry,
} from './segment-cache/bfcache'
import type { VaryParams } from '../../shared/lib/segment-cache/vary-params-decoding'
import {
  DEFERRED,
  isDeferredRsc,
  createCacheNode,
  createRenderTree,
  createRouterStateForSegment,
  type PendingDeferredRsc,
  type FulfilledDeferredRsc,
  type RejectedDeferredRsc,
} from './initial-render-tree'
export { isDeferredRsc }

// This is yet another tree type that is used to track pending promises that
// need to be fulfilled once the dynamic data is received. The terminal nodes of
// this tree represent the new Cache Node trees that were created during this
// request. We can't use the Cache Node tree or Route State tree directly
// because those include reused nodes, too. This tree is discarded as soon as
// the navigation response is received.
export type NavigationTask = {
  status: NavigationTaskStatus
  // The router state that corresponds to the tree that this Task represents.
  route: FlightRouterState
  // The render tree being constructed by this task.
  node: RouteTree<CacheNode>
  // The tree sent to the server during the dynamic request. If all the segments
  // are static, then this will be null, and no server request is required.
  // Otherwise, this is the same as `route`, except with the `refetch` marker
  // set on the top-most segment that needs to be fetched.
  dynamicRequestTree: FlightRouterState | null
  children: Map<string, NavigationTask> | null
}

// The task-side counterpart of RootRouteTree; collapses into it once tasks
// are route trees.
export type RootNavigationTask = {
  tree: NavigationTask
  head: NavigationTask
}

export function createRootNavigationTask(
  tree: NavigationTask,
  head: NavigationTask
): RootNavigationTask {
  return { tree, head }
}

export const enum FreshnessPolicy {
  Default,
  Hydration,
  HistoryTraversal,
  RefreshAll,
  HMRRefresh,
  Gesture,
  // The prepare phase of `router.experimental_prepare()`. Behaves like
  // Default, except the result is never committed, and nothing is retried if
  // the requests fail. Its only lasting effect is the data written into the
  // BFCache, which the commit reuses.
  Prepare,
  // The commit phase of `router.experimental_prepare()`. A fresh navigation,
  // like Default, except that like HistoryTraversal it reads from the BFCache
  // regardless of stale time — but only entries written since the prepare
  // phase started (`preparedAt`).
  CommitPrepared,
}

const enum NavigationTaskStatus {
  Pending,
  Fulfilled,
  Rejected,
}

/**
 * When a NavigationTask finishes, there may or may not be data still missing,
 * necessitating a retry.
 */
const enum NavigationTaskExitStatus {
  /**
   * The request was superseded by a newer navigation and aborted. No retry is
   * needed; the newer request owns the tree from here.
   */
  Canceled = -1,
  /**
   * No additional navigation is required.
   */
  Done = 0,
  /**
   * Some data failed to load, presumably due to a route tree mismatch. Perform
   * a soft retry to reload the entire tree (re-fetching the dynamic data).
   */
  SoftRetry = 1,
  /**
   * Some data failed to load in an unrecoverable way, e.g. in an inactive
   * parallel route. Fall back to a hard (MPA-style) retry.
   */
  HardRetry = 2,
  /**
   * The route tree matched, but the request was redirected, so the navigation
   * committed the wrong canonical URL. The route cache is no longer reliable
   * (the redirect implies a server change the prediction couldn't account for),
   * so we re-resolve the route — but the data we already received is correct, so
   * the retry reuses it instead of re-fetching.
   */
  RedirectRetry = 3,
}

export type NavigationRequestAccumulation = {
  separateRefreshUrls: Set<string> | null
  /**
   * Set when a navigation creates new segments that should be scrolled to.
   * Stays null when no new segments are created (e.g. during a refresh where
   * the route structure didn't change).
   */
  scrollRef: ScrollRef | null
}

/**
 * A locked navigation's withheld-data gate, for the Instant Navigation Testing
 * API. Captured — as an immutable promise — when the navigation begins (via
 * `beginLockedNavigation`) or when router work spawns a dynamic write outside
 * a navigation (via `getCurrentNavigationLock`), and threaded to the write,
 * which awaits it before applying dynamic data. Resolves when a newer locked
 * navigation begins or the lock is released. Because the capture happens at
 * spawn time, a newer navigation's rollover releases this write rather than
 * re-gating it. Threaded as `NavigationLock | null`; null whenever the testing
 * API is not active.
 */
export type NavigationLock = Promise<void>

const noop = () => {}

export function createInitialRenderTreeForHydration(
  navigatedAt: number,
  initialRoot: RootRouteTree<RSCSegmentData | null>,
  seedDynamicStaleAt: number
): RootNavigationTask {
  return buildNavigationRenderTree(
    navigatedAt,
    null,
    '',
    null,
    initialRoot,
    FreshnessPolicy.Hydration,
    seedDynamicStaleAt,
    false,
    { separateRefreshUrls: null, scrollRef: null },
    segmentCacheMap,
    false,
    null
  )!
}

export function startPPRNavigation(
  navigatedAt: number,
  oldUrl: URL,
  oldRenderedSearch: string,
  oldRoot: RootRouteTree<CacheNode>,
  newRoot: RootRouteTree<RSCSegmentData | null>,
  freshness: FreshnessPolicy,
  seedDynamicStaleAt: number,
  isSamePageNavigation: boolean,
  accumulation: NavigationRequestAccumulation,
  map: CacheMap<SegmentCacheEntry>,
  restrictToShell: boolean,
  preparedAt: number | null
): RootNavigationTask | null {
  return buildNavigationRenderTree(
    navigatedAt,
    oldUrl,
    oldRenderedSearch,
    oldRoot,
    newRoot,
    freshness,
    seedDynamicStaleAt,
    isSamePageNavigation,
    accumulation,
    map,
    restrictToShell,
    preparedAt
  )
}

function buildNavigationRenderTree(
  navigatedAt: number,
  oldUrl: URL | null,
  oldRenderedSearch: string,
  oldRoot: RootRouteTree<CacheNode> | null,
  newRoot: RootRouteTree<RSCSegmentData | null>,
  freshness: FreshnessPolicy,
  seedDynamicStaleAt: number,
  isSamePageNavigation: boolean,
  accumulation: NavigationRequestAccumulation,
  map: CacheMap<SegmentCacheEntry>,
  restrictToShell: boolean,
  preparedAt: number | null
): RootNavigationTask | null {
  const oldRootRefreshState: RefreshState | null =
    oldUrl !== null
      ? {
          canonicalUrl: createHrefFromUrl(oldUrl),
          renderedSearch: oldRenderedSearch as NormalizedSearch,
        }
      : null
  const shouldRefreshDynamicData =
    freshness === FreshnessPolicy.RefreshAll ||
    freshness === FreshnessPolicy.HMRRefresh

  function walk(
    oldRenderTree: RouteTree<CacheNode> | null,
    newRouteTree: RouteTree<RSCSegmentData | null>,
    parentNeedsDynamicRequest: boolean,
    parentRefreshState: RefreshState | null
  ): NavigationTask | null {
    if (
      oldRenderTree !== null &&
      !doesRouteStructureMatch(oldRenderTree, newRouteTree)
    ) {
      const newSegment = newRouteTree.segment
      if (
        ((newRouteTree.prefetchHints & PrefetchHint.IsRootLayoutOrAbove) !==
          0 &&
          isNavigatingToNewRootLayout(oldRenderTree, newRouteTree)) ||
        newSegment === NOT_FOUND_SEGMENT_KEY ||
        oldRenderTree.segment === NOT_FOUND_SEGMENT_KEY
      ) {
        return null
      }
      oldRenderTree = null
      parentRefreshState = null
    }

    const newSlots = newRouteTree.slots
    const isLeafSegment = newSlots === null
    let newRenderTree: RouteTree<CacheNode>
    let needsDynamicRequest: boolean
    let paramsChange = ParamsChange.None
    let refreshState: RefreshState | null = null

    const makeSegment = (id: number) =>
      createRenderTreeForSegment(
        navigatedAt,
        newRouteTree,
        freshness,
        seedDynamicStaleAt,
        id,
        map,
        restrictToShell,
        preparedAt
      )

    if (oldRenderTree === null) {
      ;[newRenderTree, needsDynamicRequest] = makeSegment(
        generateBFCacheId(freshness)
      )
      accumulateScrollRef(freshness, newRenderTree.data, accumulation)
    } else {
      paramsChange = compareParams(
        oldRenderTree.varyPath,
        newRouteTree.varyPath
      )
      if (paramsChange !== ParamsChange.None) {
        const bfcacheId =
          paramsChange === ParamsChange.PathParam
            ? generateBFCacheId(freshness)
            : oldRenderTree.data.bfcacheId
        const oldCacheNode = oldRenderTree.data
        const canReuseOnParamChange =
          (freshness === FreshnessPolicy.Default ||
            freshness === FreshnessPolicy.Prepare ||
            freshness === FreshnessPolicy.CommitPrepared ||
            freshness === FreshnessPolicy.Gesture) &&
          !didReadChangedParam(
            oldRenderTree.varyPath,
            newRouteTree.varyPath,
            oldCacheNode.varyParams
          )
        if (canReuseOnParamChange) {
          const cacheNode = createCacheNode(
            oldCacheNode.rsc,
            oldCacheNode.prefetchRsc,
            oldCacheNode.varyParams,
            bfcacheId
          )
          if (freshness !== FreshnessPolicy.Gesture) {
            writeToBFCache(
              navigatedAt,
              newRouteTree.varyPath,
              cacheNode,
              seedDynamicStaleAt
            )
          }
          newRenderTree = createRenderTree(newRouteTree, cacheNode)
          needsDynamicRequest = false
        } else {
          ;[newRenderTree, needsDynamicRequest] = makeSegment(bfcacheId)
        }
        if (isLeafSegment || paramsChange === ParamsChange.PathParam) {
          accumulateScrollRef(freshness, newRenderTree.data, accumulation)
        }
      } else if (
        shouldRefreshDynamicData ||
        (isLeafSegment && isSamePageNavigation)
      ) {
        ;[newRenderTree, needsDynamicRequest] = makeSegment(
          oldRenderTree.data.bfcacheId
        )
        newRenderTree.data.scrollRef = oldRenderTree.data.scrollRef
      } else {
        newRenderTree = createRenderTree(newRouteTree, oldRenderTree.data)
        needsDynamicRequest = false
      }

      refreshState = newRouteTree.refreshState ?? parentRefreshState
      newRenderTree.refreshState = refreshState
      if (needsDynamicRequest && refreshState !== null) {
        accumulateRefreshUrl(accumulation, refreshState)
      }
    }

    const patchedRouterStateChildren: Record<string, FlightRouterState> = {}
    const dynamicRequestTreeChildren: Record<string, FlightRouterState> = {}
    let taskChildren: Map<string, NavigationTask> | null = null
    let childNeedsDynamicRequest = false

    if (newSlots !== null) {
      const oldRenderTreeSlots = oldRenderTree?.slots ?? null
      const newRenderTreeSlots = new Map<string, RouteTree<CacheNode>>()
      newRenderTree.slots = newRenderTreeSlots
      taskChildren = new Map()
      for (let [parallelRouteKey, newRouteTreeChild] of newSlots) {
        let oldRenderTreeChild: RouteTree<CacheNode> | null = null
        if (oldRenderTree !== null) {
          const found = oldRenderTreeSlots?.get(parallelRouteKey)
          if (found === undefined) return null
          oldRenderTreeChild = found
          if (
            freshness !== FreshnessPolicy.HistoryTraversal &&
            newRouteTreeChild.segment === DEFAULT_SEGMENT_KEY &&
            oldRenderTreeChild.segment !== DEFAULT_SEGMENT_KEY &&
            paramsChange !== ParamsChange.PathParam
          ) {
            newRouteTreeChild = reuseActiveSegmentInDefaultSlot(
              oldRootRefreshState!,
              oldRenderTreeChild
            )
          }
        }

        const taskChild = walk(
          oldRenderTreeChild,
          newRouteTreeChild,
          parentNeedsDynamicRequest || needsDynamicRequest,
          refreshState
        )
        if (taskChild === null) return null

        taskChildren.set(parallelRouteKey, taskChild)
        newRenderTreeSlots.set(parallelRouteKey, taskChild.node)
        const taskChildRoute = taskChild.route
        patchedRouterStateChildren[parallelRouteKey] = taskChildRoute
        if (taskChild.dynamicRequestTree !== null) {
          childNeedsDynamicRequest = true
          dynamicRequestTreeChildren[parallelRouteKey] =
            taskChild.dynamicRequestTree
        } else {
          dynamicRequestTreeChildren[parallelRouteKey] = taskChildRoute
        }
      }
    }

    const newFlightRouterState = createRouterStateForSegment(
      newRouteTree,
      patchedRouterStateChildren,
      refreshState
    )

    return createNavigationTask(
      needsDynamicRequest
        ? NavigationTaskStatus.Pending
        : NavigationTaskStatus.Fulfilled,
      newFlightRouterState,
      newRenderTree,
      createDynamicRequestTree(
        newFlightRouterState,
        dynamicRequestTreeChildren,
        needsDynamicRequest,
        childNeedsDynamicRequest,
        parentNeedsDynamicRequest
      ),
      taskChildren
    )
  }

  const tree = walk(oldRoot?.tree ?? null, newRoot.tree, false, null)
  if (tree === null) return null
  const head = walk(oldRoot?.head ?? null, newRoot.head, false, null)
  if (head === null) return null
  return createRootNavigationTask(tree, head)
}

// TODO: Unify NavigationTask with CacheNode.
function createNavigationTask(
  status: NavigationTaskStatus,
  route: FlightRouterState,
  node: RouteTree<CacheNode>,
  dynamicRequestTree: FlightRouterState | null,
  children: Map<string, NavigationTask> | null
): NavigationTask {
  return {
    status,
    route,
    node,
    dynamicRequestTree,
    children,
  }
}

function accumulateScrollRef(
  freshness: FreshnessPolicy,
  cacheNode: CacheNode,
  accumulation: NavigationRequestAccumulation
): void {
  // Hydration (initial render — no scroll) and HistoryTraversal (back/forward
  // — scroll restoration is handled separately) do not attach a scrollRef.
  if (
    freshness !== FreshnessPolicy.Hydration &&
    freshness !== FreshnessPolicy.HistoryTraversal
  ) {
    cacheNode.scrollRef = accumulation.scrollRef ??= {
      current: true,
      hashFragment: null,
    }
  }
}

function patchRouterStateWithNewChildren(
  baseRouterState: FlightRouterState,
  newChildren: { [parallelRouteKey: string]: FlightRouterState }
): FlightRouterState {
  const clone = baseRouterState.slice() as FlightRouterState
  clone[1] = newChildren
  return clone
}

function createDynamicRequestTree(
  newRouterState: FlightRouterState,
  dynamicRequestTreeChildren: Record<string, FlightRouterState>,
  needsDynamicRequest: boolean,
  childNeedsDynamicRequest: boolean,
  parentNeedsDynamicRequest: boolean
): FlightRouterState | null {
  if (!needsDynamicRequest && !childNeedsDynamicRequest) {
    return null
  }
  const dynamicRequestTree = patchRouterStateWithNewChildren(
    newRouterState,
    dynamicRequestTreeChildren
  )
  if (needsDynamicRequest && !parentNeedsDynamicRequest) {
    dynamicRequestTree[3] = 'refetch'
  }
  return dynamicRequestTree
}

function accumulateRefreshUrl(
  accumulation: NavigationRequestAccumulation,
  refreshState: RefreshState
) {
  const refreshUrl = refreshState.canonicalUrl
  if (accumulation.separateRefreshUrls === null) {
    accumulation.separateRefreshUrls = new Set([refreshUrl])
  } else {
    accumulation.separateRefreshUrls.add(refreshUrl)
  }
}

function reuseActiveSegmentInDefaultSlot(
  oldRootRefreshState: RefreshState,
  oldRenderTree: RouteTree<CacheNode>
): RouteTree<RSCSegmentData | null> {
  const source = oldRenderTree.refreshState ?? oldRootRefreshState
  const reusedRouteTree = rebaseInactiveRouteTree(oldRenderTree)
  reusedRouteTree.refreshState = {
    canonicalUrl: source.canonicalUrl,
    renderedSearch: source.renderedSearch,
  }
  return reusedRouteTree
}

function createRenderTreeForSegment(
  now: number,
  // A route tree node, or the one-node metadata tree that stands in for the
  // head (see createMetadataRouteTree).
  tree: RouteTree<RSCSegmentData | null>,
  freshness: FreshnessPolicy,
  dynamicStaleAt: number,
  bfcacheId: number,
  map: CacheMap<SegmentCacheEntry>,
  // Instant Navigation Testing API only — restricts segment reads to shell
  // entries. Always false outside the testing API. See navigation-testing-lock.
  restrictToShell: boolean,
  // When freshness is CommitPrepared, the time the prepare phase started.
  // Null for all other navigations.
  preparedAt: number | null
): [RouteTree<CacheNode>, boolean] {
  const seedData = tree.data
  const seedRsc = seedData !== null ? seedData.rsc : null
  const seedVaryParams = seedData !== null ? seedData.varyParams : null

  const makeBFCacheHit = (
    entry: BFCacheEntry,
    id: number,
    dropIfResolved: boolean
  ): [RouteTree<CacheNode>, boolean] => [
    createRenderTree(
      tree,
      createCacheNode(
        entry.rsc,
        dropIfResolved && didBFCacheEntryRscResolve(entry)
          ? null
          : entry.prefetchRsc,
        entry.varyParams,
        id
      )
    ),
    false,
  ]

  if (freshness === FreshnessPolicy.Hydration) {
    // This is not related to the BFCache but it is a special case.
    //
    // We should never spawn network requests during hydration. We must treat
    // the initial payload as authoritative, because the initial page load is
    // used as a last-ditch mechanism for recovering the app.
    //
    // This is also an important safety check because if this leaks into the
    // server rendering path (which theoretically it never should because the
    // server payload should be consistent), the server would hang because these
    // promises would never resolve.
    //
    // TODO: There is an existing case where the global "not found" boundary
    // triggers this path. But it does render correctly despite that. That's an
    // unusual render path so it's not surprising, but we should look into
    // modeling it in a more consistent way. See also the /_notFound special
    // case in updateRenderTreeOnNavigation.
    const cacheNode = createCacheNode(seedRsc, null, seedVaryParams, bfcacheId)
    writeToBFCache(now, tree.varyPath, cacheNode, dynamicStaleAt)
    return [createRenderTree(tree, cacheNode), false]
  }

  if (freshness === FreshnessPolicy.HistoryTraversal) {
    const entry = readFromBFCache(tree.varyPath)
    if (entry !== null) {
      // Only show prefetched data if the dynamic data is still pending. This
      // avoids a flash back to the prefetch state in a case where it's highly
      // likely to have already streamed in.
      // Restore the bfcacheId from the cached entry so that back/forward
      // navigations preserve the original id, regardless of whether
      // `cacheComponents` Activity preservation is enabled.
      return makeBFCacheHit(entry, entry.bfcacheId, true)
    }
  } else if (
    freshness === FreshnessPolicy.CommitPrepared ||
    freshness === FreshnessPolicy.Default ||
    freshness === FreshnessPolicy.Prepare
  ) {
    if (
      process.env.__NEXT_PREPARE_NAVIGATION &&
      freshness === FreshnessPolicy.CommitPrepared &&
      preparedAt !== null
    ) {
      // Reuse the data seeded by the prepare phase, even if it's stale,
      // including any segments whose dynamic data is still streaming in.
      // TODO: This accepts entries written by any navigation in the same
      // millisecond as the prepare phase started. Track an epoch on BFCache
      // entries instead, similar to how the prefetch cache works.
      const preparedEntry = readFromBFCacheSincePreparedAt(
        preparedAt,
        tree.varyPath
      )
      if (preparedEntry !== null) {
        // As with a back/forward navigation, skip the prefetched state if
        // the dynamic data has already started arriving. Unlike a
        // back/forward navigation, this is a fresh navigation, so we use
        // the caller-supplied bfcacheId.
        return makeBFCacheHit(preparedEntry, bfcacheId, true)
      }
      // Nothing was seeded by the prepare phase. Proceed like a regular
      // navigation.
    }
    // Check BFCache during regular navigations. The entry's staleAt
    // determines whether it's still fresh. This is used when
    // staleTimes.dynamic is configured globally or when a page exports
    // unstable_dynamicStaleTime for per-page control.
    const bfcacheEntry = readFromBFCacheDuringRegularNavigation(
      now,
      tree.varyPath
    )
    if (bfcacheEntry !== null) {
      // A regular navigation that happens to read cached data is still a
      // fresh navigation, so we use the caller-supplied bfcacheId — the
      // BFCacheEntry's id is only restored on history-traversal
      // navigations.
      return makeBFCacheHit(bfcacheEntry, bfcacheId, false)
    }
  }
  // RefreshAll, HMRRefresh, and Gesture do not consult the BFCache.

  let cachedRsc: React.ReactNode | null = null
  let isCachedRscPartial = true
  let cachedVaryParams: VaryParams | null = null

  const segmentEntry = readSegmentCacheEntryForNavigation(
    now,
    map,
    tree.varyPath,
    restrictToShell
  )
  if (segmentEntry !== null) {
    if (segmentEntry.status === EntryStatus.Fulfilled) {
      // Happy path: a cache hit
      cachedRsc = segmentEntry.rsc
      isCachedRscPartial =
        segmentEntry.completeness !== Completeness.FullyComplete
      cachedVaryParams = segmentEntry.varyParams
    } else if (segmentEntry.status === EntryStatus.Pending) {
      // We haven't received data for this segment yet, but there's already
      // an in-progress request. Since it's extremely likely to arrive
      // before the dynamic data response, we might as well use it.
      cachedRsc = waitForSegmentCacheEntry(segmentEntry).then((entry) =>
        entry !== null ? entry.rsc : null
      )
      // The entry's data hasn't arrived, and neither has the source of the
      // params it depends on; `cachedVaryParams` stays null.
      // Because the request is still pending, we typically don't know yet
      // whether the response will be partial. We shouldn't skip this segment
      // during the dynamic navigation request. Otherwise, we might need to
      // do yet another request to fill in the remaining data, creating
      // a waterfall.
      //
      // The exception is a request we expect to return the segment fully
      // complete, like a legacy prefetch. If so, we can assume the response
      // will have nothing left to request.
      isCachedRscPartial =
        segmentEntry.completeness !== Completeness.FullyComplete
    }
  }

  if (
    process.env.__NEXT_OPTIMISTIC_ROUTING &&
    tree.segment === HEAD_REQUEST_KEY &&
    isCachedRscPartial
  ) {
    // TODO: When optimistic routing is enabled, don't block on waiting for
    // the viewport to resolve. This is a temporary workaround until Vary
    // Params are tracked when rendering the metadata. We'll fix it before
    // this feature is stable. However, it's not a critical issue because 1)
    // it will stream in eventually anyway 2) metadata is wrapped in an
    // internal Suspense boundary, so is always non-blocking; this only
    // affects the viewport node, which is meant to blocking, however... 3)
    // before Segment Cache landed this wasn't always the case, anyway, so
    // it's unlikely that many people are relying on this behavior. Still,
    // will be fixed before stable. It's the very next step in the sequence of
    // work on this project.
    //
    // This line of code works because the App Router treats `null` as
    // "no renderable head available", rather than an empty head. React treats
    // an empty string as empty.
    cachedRsc = ''
  }

  // Now combine the cached data with the seed data to determine what we can
  // render immediately, versus what needs to stream in later.

  const prefetchRsc = isCachedRscPartial ? cachedRsc : null
  const rsc = isCachedRscPartial ? (seedRsc ?? createDeferredRsc()) : cachedRsc
  const varyParams = isCachedRscPartial
    ? seedRsc !== null
      ? seedVaryParams
      : null
    : cachedVaryParams
  const doesSegmentNeedDynamicRequest = seedRsc === null && isCachedRscPartial

  const cacheNode = createCacheNode(rsc, prefetchRsc, varyParams, bfcacheId)
  if (freshness !== FreshnessPolicy.Gesture) {
    writeToBFCache(now, tree.varyPath, cacheNode, dynamicStaleAt)
  }

  return [createRenderTree(tree, cacheNode), doesSegmentNeedDynamicRequest]
}

function didBFCacheEntryRscResolve(entry: BFCacheEntry): boolean {
  const rsc = entry.rsc
  return !isDeferredRsc(rsc) || rsc.status !== 'pending'
}

// Globally-unique counter for fresh bfcacheIds. Incremented every time a new
// CacheNode is created on the client. The id surfaces to user code as a
// string via `useRouter().bfcacheId`.
let nextBFCacheId = 0

function generateBFCacheId(freshness: FreshnessPolicy): number {
  // Server-side rendering and the initial client-side hydration tree both
  // use a fixed sentinel so they reconcile cleanly across hydration. The
  // counter only advances on real client-side navigations after hydration.
  if (typeof window === 'undefined') return 0
  if (freshness === FreshnessPolicy.Hydration) return 0
  return ++nextBFCacheId
}

// Represents whether the previuos navigation resulted in a route tree mismatch.
// A mismatch results in a refresh of the page. If there are two successive
// mismatches, we will fall back to an MPA navigation, to prevent a retry loop.
let previousNavigationDidMismatch = false

// Writes a dynamic server response into the tree created by
// updateRenderTreeOnNavigation. All pending promises that were spawned by the
// navigation will be resolved, either with dynamic data from the server, or
// `null` to indicate that the data is missing.
//
// A `null` value will trigger a lazy fetch during render, which will then patch
// up the tree using the same mechanism as the non-PPR implementation
// (serverPatchReducer).
//
// Usually, the server will respond with exactly the subset of data that we're
// waiting for — everything below the nearest shared layout. But technically,
// the server can return anything it wants.
//
// This does _not_ create a new tree; it modifies the existing one in place.
// Which means it must follow the Suspense rules of cache safety.
export function spawnDynamicRequests(
  navigation: RootNavigationTask,
  primaryUrl: URL,
  nextUrl: string | null,
  freshnessPolicy: FreshnessPolicy,
  accumulation: NavigationRequestAccumulation,
  // The route cache entry used for this navigation, if it came from route
  // prediction. Passed through so it can be marked as having a dynamic rewrite
  // if the server returns a different pathname than expected (indicating
  // dynamic rewrite behavior that varies by param value).
  routeCacheEntry: FulfilledRouteCacheEntry | null,
  // The original navigation's push/replace intent. Threaded through to the
  // server-patch retry logic so it can inherit the intent if the original
  // transition hasn't committed yet.
  navigateType: 'push' | 'replace',
  navigationLock: NavigationLock | null,
  // The segment cache map this navigation is bound to. See `segmentCacheMap`
  // in cache.ts.
  map: CacheMap<SegmentCacheEntry>,
  signal: AbortSignal | undefined
): void {
  let dynamicRequestTree = navigation.tree.dynamicRequestTree
  if (dynamicRequestTree === null) {
    if (navigation.head.status === NavigationTaskStatus.Pending) {
      // Every segment is cached, but the head is not. Ask the server for the
      // head alone.
      dynamicRequestTree = MetadataOnlyRequestTree
    } else {
      // This navigation was fully cached. There are no dynamic requests to spawn.
      if (freshnessPolicy !== FreshnessPolicy.Prepare) {
        previousNavigationDidMismatch = false
      }
      return
    }
  }

  // This is intentionally not an async function to discourage the caller from
  // awaiting the result. Any subsequent async operations spawned by this
  // function should result in a separate navigation task, rather than
  // block the original one.
  //
  // In this function we spawn (but do not await) all the network requests that
  // block the navigation, and collect the promises. The next function,
  // `finishNavigationTask`, can await the promises in any order without
  // accidentally introducing a network waterfall.
  const primaryRequestPromise = fetchMissingDynamicData(
    navigation.tree,
    navigation.head,
    dynamicRequestTree,
    primaryUrl,
    nextUrl,
    freshnessPolicy,
    routeCacheEntry,
    navigationLock,
    map,
    signal
  )

  const separateRefreshUrls = accumulation.separateRefreshUrls
  let refreshRequestPromises: Array<
    ReturnType<typeof fetchMissingDynamicData>
  > | null = null
  if (separateRefreshUrls !== null) {
    // There are multiple URLs that we need to request the data from. This
    // happens when a "default" parallel route slot is present in the tree, and
    // its data cannot be fetched from the current route. We need to split the
    // combined dynamic request tree into separate requests per URL.

    // TODO: Create a scoped dynamic request tree that omits anything that
    // is not relevant to the given URL. Without doing this, the server may
    // sometimes render more data than necessary; this is not a regression
    // compared to the pre-Segment Cache implementation, though, just an
    // optimization we can make in the future.

    // Construct a request tree for each additional refresh URL. This will
    // prune away everything except the parts of the tree that match the
    // given refresh URL.
    refreshRequestPromises = []
    const canonicalUrl = createHrefFromUrl(primaryUrl)
    for (const refreshUrl of separateRefreshUrls) {
      if (refreshUrl === canonicalUrl) {
        // We already initiated a request for the this URL, above. Skip it.
        // TODO: This only happens because the main URL is not tracked as
        // part of the separateRefreshURLs set. There's probably a better way
        // to structure this so this case doesn't happen.
        continue
      }
      // TODO: Create a scoped dynamic request tree that omits anything that
      // is not relevant to the given URL. Without doing this, the server may
      // sometimes render more data than necessary; this is not a regression
      // compared to the pre-Segment Cache implementation, though, just an
      // optimization we can make in the future.
      // const scopedDynamicRequestTree = splitTaskByURL(task, refreshUrl)
      const scopedDynamicRequestTree = dynamicRequestTree
      if (scopedDynamicRequestTree !== null) {
        refreshRequestPromises.push(
          fetchMissingDynamicData(
            navigation.tree,
            // The head belongs to the primary URL.
            null,
            scopedDynamicRequestTree,
            new URL(refreshUrl, location.origin),
            // TODO: Just noticed that this should actually the Next-Url at the
            // time the refresh URL was set, not the current Next-Url. Need to
            // start tracking this alongside the refresh URL. In the meantime,
            // if a refresh fails due to a mismatch, it will trigger a
            // hard refresh.
            nextUrl,
            freshnessPolicy,
            routeCacheEntry,
            navigationLock,
            map,
            signal
          )
        )
      }
    }
  }

  // Further async operations are moved into this separate function to
  // discourage sequential network requests.
  const voidPromise = finishNavigationTask(
    navigation,
    nextUrl,
    primaryRequestPromise,
    refreshRequestPromises,
    routeCacheEntry,
    navigateType,
    freshnessPolicy
  )
  // `finishNavigationTask` is responsible for error handling, so we can attach
  // noop callbacks to this promise.
  voidPromise.then(noop, noop)
}

async function finishNavigationTask(
  navigation: RootNavigationTask,
  nextUrl: string | null,
  primaryRequestPromise: ReturnType<typeof fetchMissingDynamicData>,
  refreshRequestPromises: Array<
    ReturnType<typeof fetchMissingDynamicData>
  > | null,
  routeCacheEntry: FulfilledRouteCacheEntry | null,
  navigateType: 'push' | 'replace',
  freshnessPolicy: FreshnessPolicy
): Promise<void> {
  // Wait for all the requests to finish, or for the first one to fail.
  let exitStatus = await waitForRequestsToFinish(
    primaryRequestPromise,
    refreshRequestPromises
  )

  // Once the all the requests have finished, check the tree for any remaining
  // pending tasks. If anything is still pending, it means the server response
  // does not match the client, and we must refresh to get back to a consistent
  // state. We can skip this step if we already detected a mismatch during the
  // first phase; it doesn't matter in that case because we're going to refresh
  // the whole tree regardless.
  if (exitStatus === NavigationTaskExitStatus.Done) {
    exitStatus = abortRemainingPendingTasks(navigation.tree, null, null)
    // A response without a head is a mismatch, like any missing segment. The
    // head's deferred rsc must be resolved to `null` here, never rejected: it
    // renders at the app root, so a rejection would hit the root error
    // boundary while the retry is in flight.
    const headExitStatus = abortRemainingPendingTasks(
      navigation.head,
      null,
      null
    )
    if (headExitStatus > exitStatus) {
      exitStatus = headExitStatus
    }
  }

  if (
    process.env.__NEXT_PREPARE_NAVIGATION &&
    freshnessPolicy === FreshnessPolicy.Prepare
  ) {
    // These are the requests of a prepared navigation
    // (`router.experimental_prepare()`). Preparing must never navigate on its
    // own, so we skip the retry, including when the commit has already
    // happened while these requests were in flight.
    //
    // TODO: Handle failures. Currently, the BFCache entries written by the
    // prepare phase are left as-is: a mismatch leaves segments that lazily
    // fetch during render, a network error leaves segments that error, and a
    // redirect leaves the wrong canonical URL. The commit (and any
    // back/forward navigation) will render them. Instead, perform the retry as
    // another prepare-style navigation that only fills the cache, and track
    // the mismatch loop guard per prepared navigation rather than globally.
    return
  }

  if (exitStatus === NavigationTaskExitStatus.Canceled) return
  if (exitStatus === NavigationTaskExitStatus.Done) {
    previousNavigationDidMismatch = false
    return
  }
  const [, primaryUrl, primarySeed] = await primaryRequestPromise
  dispatchRetryDueToTreeMismatch(
    exitStatus === NavigationTaskExitStatus.HardRetry,
    primaryUrl,
    nextUrl,
    primarySeed,
    navigation,
    routeCacheEntry,
    navigateType,
    exitStatus === NavigationTaskExitStatus.RedirectRetry
      ? FreshnessPolicy.HistoryTraversal
      : FreshnessPolicy.RefreshAll
  )
}

function waitForRequestsToFinish(
  primaryRequestPromise: ReturnType<typeof fetchMissingDynamicData>,
  refreshRequestPromises: Array<
    ReturnType<typeof fetchMissingDynamicData>
  > | null
) {
  return new Promise<NavigationTaskExitStatus>((resolve) => {
    const onFulfill = ([status]: [NavigationTaskExitStatus, URL, unknown]) => {
      if (status === NavigationTaskExitStatus.Done) {
        if (--remainingCount === 0) resolve(NavigationTaskExitStatus.Done)
      } else {
        resolve(status)
      }
    }
    const onReject = () => resolve(NavigationTaskExitStatus.HardRetry)
    let remainingCount = 1
    primaryRequestPromise.then(onFulfill, onReject)
    if (refreshRequestPromises !== null) {
      remainingCount += refreshRequestPromises.length
      refreshRequestPromises.forEach((p) => p.then(onFulfill, onReject))
    }
  })
}

function dispatchRetryDueToTreeMismatch(
  isHardRetry: boolean,
  retryUrl: URL,
  retryNextUrl: string | null,
  seed: NavigationSeed | null,
  navigation: RootNavigationTask,
  // The route cache entry used for this navigation, if it came from route
  // prediction. If the navigation results in a mismatch, we mark it as having
  // a dynamic rewrite so future predictions bail out.
  routeCacheEntry: FulfilledRouteCacheEntry | null,
  // The original navigation's push/replace intent.
  originalNavigateType: 'push' | 'replace',
  // Freshness policy for the retry navigation. `RefreshAll` re-fetches the
  // tree's dynamic data (used for genuine tree mismatches). `HistoryTraversal`
  // reuses the data already in the tree (used when only the URL needs
  // correcting after a redirect).
  retryFreshnessPolicy:
    | FreshnessPolicy.RefreshAll
    | FreshnessPolicy.HistoryTraversal
) {
  // If the navigation used a route prediction, mark the node it was predicted
  // from as having a dynamic rewrite since it resulted in a mismatch. A route
  // entry the server resolved has nothing to mark: nothing was predicted
  // from it.
  if (routeCacheEntry !== null) {
    const predictedFrom = routeCacheEntry.predictedFrom
    if (predictedFrom !== null) {
      predictedFrom.hasDynamicRewrite = true
    }
  } else if (seed !== null) {
    // Even without a direct reference to the route cache entry, we can still
    // mark the route as having a dynamic rewrite by traversing the known route
    // tree. This handles cases where the navigation didn't originate from a
    // route prediction, but still needs to mark the pattern.
    const now = Date.now()
    discoverKnownRoute(
      now,
      retryUrl.pathname,
      retryUrl.search as NormalizedSearch,
      retryNextUrl,
      null,
      seed.root,
      false, // couldBeIntercepted - doesn't matter, we're just marking hasDynamicRewrite
      createHrefFromUrl(retryUrl),
      seed.renderedSearch,
      false, // supportsPerSegmentPrefetching - doesn't matter, we're just marking hasDynamicRewrite
      true // hasDynamicRewrite
    )
  }

  // Invalidate all route cache entries. If the navigation used a route entry
  // the server resolved, its tree is what the server just contradicted, so
  // the retry must re-fetch it rather than navigate with it again. This also
  // triggers re-prefetching of visible links.
  invalidateRouteCacheEntries(retryNextUrl, {
    tree: navigation.tree.node,
    head: navigation.head.node,
  })

  // If this is the second time in a row that a navigation resulted in a
  // mismatch, fall back to a hard (MPA) refresh.
  isHardRetry = isHardRetry || previousNavigationDidMismatch
  previousNavigationDidMismatch = true

  // If the original navigation hasn't committed to the browser history yet
  // (the transition suspended before React committed), inherit its push/replace
  // intent. Otherwise, the pushState already ran, so use 'replace' to avoid
  // creating a duplicate history entry.
  //
  // This works because React entangles the retry's state update with the
  // original pending transition — they commit together as a single batch,
  // so the navigate type from the retry is what HistoryUpdater ultimately sees.
  //
  // TODO: Ideally this check would happen right before we schedule the React
  // update (i.e., closer to where the action is dispatched into the queue),
  // not here where the action is constructed. But the current action queue
  // doesn't provide a natural place for that. Revisit when we refactor the
  // action queue into a more reactive navigation model.
  const baseTree = navigation.tree.route
  const lastCommitted = getLastCommittedTree()
  const retryNavigateType: 'push' | 'replace' =
    lastCommitted !== null && baseTree !== lastCommitted
      ? originalNavigateType
      : 'replace'

  const retryAction: ServerPatchAction = {
    type: RouterActionType.ServerPatch,
    previousTree: baseTree,
    url: retryUrl,
    nextUrl: retryNextUrl,
    seed,
    mpa: isHardRetry,
    navigateType: retryNavigateType,
    freshnessPolicy: retryFreshnessPolicy,
  }
  dispatchAppRouterAction(retryAction)
}

async function fetchMissingDynamicData(
  tree: NavigationTask,
  head: NavigationTask | null,
  dynamicRequestTree: FlightRouterState,
  url: URL,
  nextUrl: string | null,
  freshnessPolicy: FreshnessPolicy,
  routeCacheEntry: FulfilledRouteCacheEntry | null,
  navigationLock: NavigationLock | null,
  map: CacheMap<SegmentCacheEntry>,
  signal: AbortSignal | undefined
): Promise<[NavigationTaskExitStatus, URL, NavigationSeed | null]> {
  try {
    const result = await fetchServerResponse(url, {
      flightRouterState: dynamicRequestTree,
      nextUrl,
      isHmrRefresh: freshnessPolicy === FreshnessPolicy.HMRRefresh,
      signal,
    })
    if (typeof result === 'string') {
      return [
        NavigationTaskExitStatus.HardRetry,
        new URL(result, location.origin),
        null,
      ]
    }
    const now = Date.now()
    const seed = createNavigationSeed(
      now,
      tree.route,
      result.transportData,
      null,
      result.isResponsePartial,
      null,
      result.renderedSearch,
      null,
      result.dynamicStaleTime
    )

    if (process.env.__NEXT_EXPOSE_TESTING_API && navigationLock !== null) {
      await navigationLock
    }

    if (routeCacheEntry !== null) {
      bufferAndWriteNavigationResponse(
        now,
        result.flightResponse,
        result.isResponsePartial,
        result.responseChunks,
        dynamicRequestTree,
        result.renderedSearch,
        map
      ).catch(() => {})
    }

    const dynamicStaleAt = computeDynamicStaleAt(now, result.dynamicStaleTime)
    const didReceiveUnknownParallelRoute = writeDynamicDataIntoNavigationTask(
      tree,
      seed.root.tree,
      dynamicStaleAt,
      result.debugInfo,
      result.revealAfter
    )

    if (head !== null) {
      writeDynamicDataIntoNavigationTask(
        head,
        seed.root.head,
        dynamicStaleAt,
        result.debugInfo,
        result.revealAfter
      )
    }

    const resolvedUrl = new URL(result.canonicalUrl, location.origin)
    let didCommitWrongUrl = false
    if (routeCacheEntry !== null) {
      const committedUrl = new URL(
        routeCacheEntry.canonicalUrl,
        location.origin
      )
      didCommitWrongUrl =
        committedUrl.pathname !== resolvedUrl.pathname ||
        committedUrl.search !== resolvedUrl.search
    }

    return [
      didReceiveUnknownParallelRoute
        ? NavigationTaskExitStatus.SoftRetry
        : didCommitWrongUrl
          ? NavigationTaskExitStatus.RedirectRetry
          : NavigationTaskExitStatus.Done,
      resolvedUrl,
      seed,
    ]
  } catch {
    return [
      signal?.aborted
        ? NavigationTaskExitStatus.Canceled
        : NavigationTaskExitStatus.HardRetry,
      url,
      null,
    ]
  }
}

function writeDynamicDataIntoNavigationTask(
  task: NavigationTask,
  serverRouteTree: RouteTree<RSCSegmentData | null>,
  dynamicStaleAt: number,
  debugInfo: Array<any> | null,
  revealAfter: Promise<void> | null
): boolean {
  // A non-null data object means the response accounted for this segment,
  // even if it didn't render it (data.rsc may still be null, e.g. for the
  // intermediate segments on the path to a rendered subtree).
  const dynamicData = serverRouteTree.data
  if (task.status === NavigationTaskStatus.Pending && dynamicData !== null) {
    task.status = NavigationTaskStatus.Fulfilled
    const cacheNode = task.node.data
    finishPendingCacheNode(cacheNode, dynamicData, debugInfo, revealAfter)

    // The BFCache entry for this segment was written before the response
    // arrived. Bring it up to date with what the response filled in: its
    // staleAt (the per-page unstable_dynamicStaleTime if set, or the default
    // DYNAMIC_STALETIME_MS) and the source of the params its data depends
    // on. We only update segments that received dynamic data — static
    // segments are unaffected.
    updateBFCacheEntryFromDynamicResponse(
      serverRouteTree.varyPath,
      cacheNode,
      dynamicStaleAt
    )
  }

  const taskChildren = task.children
  const serverChildren = serverRouteTree.slots

  // Detect whether the server sends a parallel route slot that the client
  // doesn't know about.
  let didReceiveUnknownParallelRoute = false

  if (taskChildren !== null && serverChildren !== null) {
    for (const [parallelRouteKey, serverRouteTreeChild] of serverChildren) {
      const taskChild = taskChildren.get(parallelRouteKey)
      if (taskChild === undefined) {
        didReceiveUnknownParallelRoute = true
      } else if (
        doesRouteStructureMatch(taskChild.node, serverRouteTreeChild) &&
        serverRouteTreeChild.data !== null &&
        compareParams(
          taskChild.node.varyPath,
          serverRouteTreeChild.varyPath
        ) === ParamsChange.None &&
        writeDynamicDataIntoNavigationTask(
          taskChild,
          serverRouteTreeChild,
          dynamicStaleAt,
          debugInfo,
          revealAfter
        )
      ) {
        didReceiveUnknownParallelRoute = true
      }
    }
  }

  return didReceiveUnknownParallelRoute
}

function finishPendingCacheNode(
  cacheNode: CacheNode,
  dynamicData: RSCSegmentData,
  debugInfo: Array<any> | null,
  revealAfter: Promise<void> | null
): void {
  // Writes a dynamic response into an existing render tree. This does _not_
  // create a new tree, it updates the existing tree in-place. So it must follow
  // the Suspense rules of cache safety — it can resolve pending promises, but
  // it cannot overwrite existing data. It can add segments to the tree (because
  // a missing segment will cause the layout router to suspend) but it cannot
  // delete them.
  //
  // We must resolve every promise in the tree, or else it will suspend
  // indefinitely. If we did not receive data for a segment, we will resolve its
  // data promise to `null` to trigger a lazy fetch during render.

  // Use the dynamic data from the server to fulfill the deferred RSC promise.
  const rsc = cacheNode.rsc
  const dynamicSegmentData = dynamicData.rsc

  if (dynamicSegmentData === null) {
    // This particular server request did not
    // render this segment. There may be a separate pending request that will,
    // though, so we won't abort the task until all pending requests finish.
    return
  }

  // TODO: `varyParams` must always describe the render that produced `rsc`,
  // but nothing in the CacheNode type ties the two fields together; this
  // function keeps them in lockstep by writing both at once. Eventually the
  // whole CacheNode should be a thenable whose fields are populated through
  // dedicated helpers that own the state transition.
  if (rsc === null) {
    // This is a lazy cache node. We can overwrite it. This is only safe
    // because we know that the LayoutRouter suspends if `rsc` is `null`.
    cacheNode.rsc = dynamicSegmentData
    cacheNode.varyParams = dynamicData.varyParams
  } else if (isDeferredRsc(rsc) && rsc.status === 'pending') {
    // This is a deferred RSC promise. We can fulfill it with the data we just
    // received from the server. The source of the params that data depends
    // on travels with it.
    //
    // In the streaming dev render, defer the fill until `revealAfter` settles,
    // so React doesn't render the boundary's children before their row has been
    // decoded (otherwise it suspends on the still-pending children and commits
    // a premature fallback). Outside that render `revealAfter` is null and we
    // resolve immediately.
    cacheNode.varyParams = dynamicData.varyParams
    if (process.env.NODE_ENV !== 'production' && revealAfter !== null) {
      const resolveRsc = () => rsc.resolve(dynamicSegmentData, debugInfo)
      revealAfter.then(resolveRsc, resolveRsc)
    } else {
      rsc.resolve(dynamicSegmentData, debugInfo)
    }
  } else {
    // This is not a deferred RSC promise that's still pending, nor is it
    // empty, so it must have been populated by a different navigation. We
    // must not overwrite it (nor its dependency source).
  }
}

function abortRemainingPendingTasks(
  task: NavigationTask,
  error: any,
  debugInfo: Array<any> | null
): NavigationTaskExitStatus {
  let exitStatus
  if (task.status === NavigationTaskStatus.Pending) {
    // The data for this segment is still missing.
    task.status = NavigationTaskStatus.Rejected
    abortPendingCacheNode(task.node.data, error, debugInfo)

    // If the server failed to fulfill the data for this segment, it implies
    // that the route tree received from the server mismatched the tree that
    // was previously prefetched.
    //
    // In an app with fully static routes and no proxy-driven redirects or
    // rewrites, this should never happen, because the route for a URL would
    // always be the same across multiple requests. So, this implies that some
    // runtime routing condition changed, likely in a proxy, without being
    // pushed to the client.
    //
    // When this happens, we treat this the same as a refresh(). The entire
    // tree will be re-rendered from the root.
    if (task.node.refreshState === null) {
      // Trigger a "soft" refresh. Essentially the same as calling `refresh()`
      // in a Server Action.
      exitStatus = NavigationTaskExitStatus.SoftRetry
    } else {
      // The mismatch was discovered inside an inactive parallel route. This
      // implies the inactive parallel route is no longer reachable at the URL
      // that originally rendered it. Fall back to an MPA refresh.
      // TODO: An alternative could be to trigger a soft refresh but to _not_
      // re-use the inactive parallel routes this time. Similar to what would
      // happen if were to do a hard refrehs, but without the HTML page.
      exitStatus = NavigationTaskExitStatus.HardRetry
    }
  } else {
    // This segment finished. (An error here is treated as Done because they are
    // surfaced to the application during render.)
    exitStatus = NavigationTaskExitStatus.Done
  }

  const taskChildren = task.children
  if (taskChildren !== null) {
    for (const [, taskChild] of taskChildren) {
      const childExitStatus = abortRemainingPendingTasks(
        taskChild,
        error,
        debugInfo
      )
      // Propagate the exit status up the tree. The statuses are ordered by
      // their precedence.
      if (childExitStatus > exitStatus) {
        exitStatus = childExitStatus
      }
    }
  }

  return exitStatus
}

function abortPendingCacheNode(
  cacheNode: CacheNode,
  error: any,
  debugInfo: Array<any> | null
): void {
  const rsc = cacheNode.rsc
  if (isDeferredRsc(rsc)) {
    if (error === null) {
      // This will trigger a lazy fetch during render.
      rsc.resolve(null, debugInfo)
    } else {
      // This will trigger an error during rendering.
      rsc.reject(error, debugInfo)
    }
  }
}

function createDeferredRsc<
  T extends React.ReactNode = React.ReactNode,
>(): PendingDeferredRsc<T> {
  // Create an unresolved promise that represents data derived from a Flight
  // response. The promise will be resolved later as soon as we start receiving
  // data from the server, i.e. as soon as the Flight client decodes and returns
  // the top-level response object.

  // The `_debugInfo` field contains profiling information. Promises that are
  // created by Flight already have this info added by React; for any derived
  // promise created by the router, we need to transfer the Flight debug info
  // onto the derived promise.
  //
  // The debug info represents the latency between the start of the navigation
  // and the start of rendering. (It does not represent the time it takes for
  // whole stream to finish.)
  const debugInfo: Array<any> = []

  let resolve: any
  let reject: any
  const pendingRsc = new Promise<T>((res, rej) => {
    resolve = res
    reject = rej
  }) as PendingDeferredRsc<T>
  pendingRsc.status = 'pending'
  pendingRsc.resolve = (value: T, responseDebugInfo: Array<any> | null) => {
    if (pendingRsc.status === 'pending') {
      // TODO(as-any): pre-existing cast, not yet reviewed
      // eslint-disable-next-line @next/internal/no-as-any
      const fulfilledRsc: FulfilledDeferredRsc<T> = pendingRsc as any
      fulfilledRsc.status = 'fulfilled'
      fulfilledRsc.value = value
      if (responseDebugInfo !== null) {
        // Transfer the debug info to the derived promise.
        debugInfo.push.apply(debugInfo, responseDebugInfo)
      }
      resolve(value)
    }
  }
  pendingRsc.reject = (error: any, responseDebugInfo: Array<any> | null) => {
    if (pendingRsc.status === 'pending') {
      // TODO(as-any): pre-existing cast, not yet reviewed
      // eslint-disable-next-line @next/internal/no-as-any
      const rejectedRsc: RejectedDeferredRsc<T> = pendingRsc as any
      rejectedRsc.status = 'rejected'
      rejectedRsc.reason = error
      if (responseDebugInfo !== null) {
        // Transfer the debug info to the derived promise.
        debugInfo.push.apply(debugInfo, responseDebugInfo)
      }
      reject(error)
    }
  }
  pendingRsc.tag = DEFERRED
  pendingRsc._debugInfo = debugInfo

  return pendingRsc
}

/**
 * Helper for the Instant Navigation Testing API. Captures the withheld-data
 * gate of the locked navigation that is current when router work spawns a
 * dynamic write, so the write awaits that same gate even if a newer locked
 * navigation rolls the lock over before its response is applied.
 *
 * Not exposed in production builds by default.
 */
export function getCurrentNavigationLock(): NavigationLock | null {
  if (process.env.__NEXT_EXPOSE_TESTING_API) {
    const { getCurrentNavigationGate } =
      require('./segment-cache/navigation-testing-lock') as typeof import('./segment-cache/navigation-testing-lock')
    return getCurrentNavigationGate()
  }
  return null
}

/**
 * Helper for the Instant Navigation Testing API. Signals that a new locked
 * navigation is beginning: force-resolves the previous locked navigation's
 * withheld-data gate (without ending the scope) and returns a fresh gate for
 * this navigation, which the caller threads to its dynamic-data write. See
 * `beginLockedNavigation` in `navigation-testing-lock`.
 *
 * Not exposed in production builds by default.
 */
export function beginLockedNavigation(): NavigationLock | null {
  if (process.env.__NEXT_EXPOSE_TESTING_API) {
    const { beginLockedNavigation: begin } =
      require('./segment-cache/navigation-testing-lock') as typeof import('./segment-cache/navigation-testing-lock')
    return begin()
  }
  return null
}

/**
 * Helper for the Instant Navigation Testing API. Called during a history
 * traversal: resets the testing lock to a fresh pending scope, releasing any
 * withheld data from prior navigations. See `resetNavigationLockToPending` in
 * `navigation-testing-lock`.
 */
export function resetNavigationLockToPending(): void {
  if (process.env.__NEXT_EXPOSE_TESTING_API) {
    const { resetNavigationLockToPending: reset } =
      require('./segment-cache/navigation-testing-lock') as typeof import('./segment-cache/navigation-testing-lock')
    reset()
  }
}
