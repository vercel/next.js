import type { FlightRouterState } from '../../shared/lib/app-router-types'
import type { CacheNode } from '../../shared/lib/app-router-types'
import type { ScrollRef } from '../../shared/lib/app-router-types'
import { PrefetchHint } from '../../shared/lib/app-router-types'
import {
  DEFAULT_SEGMENT_KEY,
  NOT_FOUND_SEGMENT_KEY,
  PAGE_SEGMENT_KEY,
} from '../../shared/lib/segment'
import { HEAD_REQUEST_KEY } from '../../shared/lib/segment-cache/segment-value-encoding'
import { createHrefFromUrl } from './router-reducer/create-href-from-url'
import { fetchServerResponse } from './router-reducer/fetch-server-response'
import { dispatchAppRouterAction } from './use-action-queue'
import {
  ACTION_SERVER_PATCH,
  ScrollBehavior,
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
  getRenderedSearchFromVaryPath,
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
  UnknownDynamicStaleTime,
  type BFCacheEntry,
} from './segment-cache/bfcache'
import type { VaryParams } from '../../shared/lib/segment-cache/vary-params-decoding'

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
  // Set on a page in an inactive parallel route when the response for its
  // refresh URL matched, except that the server rendered different search
  // params. See retryWithUpdatedInactiveSearch.
  updatedInactiveSearch: string | null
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
   * The only data that failed to load in an inactive parallel route is for
   * pages whose rendered search was out of date. Perform a soft retry using the
   * search reported by the server.
   */
  InactiveSearchRetry = 2,
  /**
   * Some data failed to load in an unrecoverable way, e.g. in an inactive
   * parallel route. Fall back to a hard (MPA-style) retry.
   */
  HardRetry = 3,
  /**
   * The route tree matched, but the request was redirected, so the navigation
   * committed the wrong canonical URL. The route cache is no longer reliable
   * (the redirect implies a server change the prediction couldn't account for),
   * so we re-resolve the route — but the data we already received is correct, so
   * the retry reuses it instead of re-fetching.
   */
  RedirectRetry = 4,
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
  // Create the initial cache node tree, using the data embedded into the
  // HTML document.
  const accumulation: NavigationRequestAccumulation = {
    separateRefreshUrls: null,
    scrollRef: null,
  }
  const parentNeedsDynamicRequest = false
  const restrictToShell = false
  const preparedAt = null
  // Hydration is bound to the shared map.
  const map = segmentCacheMap
  const tree = createRenderTreeOnNavigation(
    navigatedAt,
    initialRoot.tree,
    FreshnessPolicy.Hydration,
    seedDynamicStaleAt,
    parentNeedsDynamicRequest,
    accumulation,
    map,
    restrictToShell,
    preparedAt
  )
  const head = createRenderTreeOnNavigation(
    navigatedAt,
    initialRoot.head,
    FreshnessPolicy.Hydration,
    seedDynamicStaleAt,
    parentNeedsDynamicRequest,
    accumulation,
    map,
    restrictToShell,
    preparedAt
  )
  return createRootNavigationTask(tree, head)
}

// Creates a new Cache Node tree (i.e. copy-on-write) that represents the
// optimistic result of a navigation, using both the current Cache Node tree and
// data that was prefetched prior to navigation.
//
// At the moment we call this function, we haven't yet received the navigation
// response from the server. It could send back something completely different
// from the tree that was prefetched — due to rewrites, default routes, parallel
// routes, etc.
//
// But in most cases, it will return the same tree that we prefetched, just with
// the dynamic holes filled in. So we optimistically assume this will happen,
// and accept that the real result could be arbitrarily different.
//
// We'll reuse anything that was already in the previous tree, since that's what
// the server does.
//
// New segments (ones that don't appear in the old tree) are assigned an
// unresolved promise. The data for these promises will be fulfilled later, when
// the navigation response is received.
//
// The tree can be rendered immediately after it is created (that's why this is
// a synchronous function). Any new trees that do not have prefetch data will
// suspend during rendering, until the dynamic data streams in.
//
// Returns the tasks for the route tree and the head, each containing both the
// updated Cache Node and a path to the pending subtrees that need to be
// resolved by the navigation response.
//
// A return value of `null` means a full-page (MPA) navigation is required.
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
  // The segment cache map this navigation is bound to: a locked navigation's
  // driving-task map, or the shared map. See `segmentCacheMap` in cache.ts.
  map: CacheMap<SegmentCacheEntry>,
  // Instant Navigation Testing API only — restricts segment reads to shell
  // entries. Always false outside the testing API. See navigation-testing-lock.
  restrictToShell: boolean,
  // When freshness is CommitPrepared, the time the prepare phase started.
  // Null for all other navigations.
  preparedAt: number | null
): RootNavigationTask | null {
  const parentNeedsDynamicRequest = false
  const parentRefreshState = null
  const oldRootRefreshState: RefreshState = {
    canonicalUrl: createHrefFromUrl(oldUrl),
    renderedSearch: oldRenderedSearch as NormalizedSearch,
  }
  const tree = updateRenderTreeOnNavigation(
    navigatedAt,
    oldRoot.tree,
    newRoot.tree,
    freshness,
    seedDynamicStaleAt,
    isSamePageNavigation,
    parentNeedsDynamicRequest,
    oldRootRefreshState,
    parentRefreshState,
    accumulation,
    map,
    restrictToShell,
    preparedAt
  )
  if (tree === null) {
    // The route tree changed at or above the root layout. Perform a full-page
    // navigation.
    return null
  }
  const head = updateRenderTreeOnNavigation(
    navigatedAt,
    oldRoot.head,
    newRoot.head,
    freshness,
    seedDynamicStaleAt,
    isSamePageNavigation,
    parentNeedsDynamicRequest,
    oldRootRefreshState,
    parentRefreshState,
    accumulation,
    map,
    restrictToShell,
    preparedAt
  )
  if (head === null) {
    // Unreachable: a one-node tree has no root layout to change and no slots.
    return null
  }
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
    updatedInactiveSearch: null,
  }
}

function updateRenderTreeOnNavigation(
  navigatedAt: number,
  oldRenderTree: RouteTree<CacheNode>,
  newRouteTree: RouteTree<RSCSegmentData | null>,
  freshness: FreshnessPolicy,
  seedDynamicStaleAt: number,
  isSamePageNavigation: boolean,
  parentNeedsDynamicRequest: boolean,
  oldRootRefreshState: RefreshState,
  parentRefreshState: RefreshState | null,
  accumulation: NavigationRequestAccumulation,
  map: CacheMap<SegmentCacheEntry>,
  // Instant Navigation Testing API only — restricts segment reads to shell
  // entries. Always false outside the testing API. See navigation-testing-lock.
  restrictToShell: boolean,
  // When freshness is CommitPrepared, the time the prepare phase started.
  // Null for all other navigations.
  preparedAt: number | null
): NavigationTask | null {
  // Check if the route structure changed. If only the params changed, that's
  // handled further down.
  const newSegment = newRouteTree.segment
  if (!doesRouteStructureMatch(oldRenderTree, newRouteTree)) {
    // This segment does not match the previous route. We're now entering the
    // new part of the target route. Switch to the "create" path.
    if (
      // Check if the route tree changed before we reached a layout. (The
      // highest-level layout in a route tree is referred to as the "root"
      // layout.) This could mean that we're navigating between two different
      // root layouts. When this happens, we perform a full-page (MPA-style)
      // navigation.
      //
      // However, the algorithm for deciding where to start rendering a route
      // (i.e. the one performed in order to reach this function) is stricter
      // than the one used to detect a change in the root layout. So just
      // because we're re-rendering a segment outside of the root layout does
      // not mean we should trigger a full-page navigation.
      //
      // Specifically, we handle dynamic parameters differently: two segments
      // are considered the same even if their parameter values are different.
      //
      // Refer to isNavigatingToNewRootLayout for details.
      //
      // Note that we only have to perform this extra traversal if this changed
      // segment is still at or above the root layout (IsRootLayoutOrAbove);
      // once we've descended past the root layout, a segment change can't alter
      // the root layout. We also only need to compare the subtree that is not
      // shared. In the common case, this branch is skipped completely.
      ((newRouteTree.prefetchHints & PrefetchHint.IsRootLayoutOrAbove) !== 0 &&
        isNavigatingToNewRootLayout(oldRenderTree, newRouteTree)) ||
      // The global Not Found route (app/global-not-found.tsx) is a special
      // case, because it acts like a root layout, but in the router tree, it
      // is rendered in the same position as app/layout.tsx.
      //
      // Any navigation to or from the global Not Found route should trigger a
      // full-page navigation.
      //
      // TODO: We should probably model this by changing the key of the root
      // segment when this happens. Then the root layout check would work
      // as expected, without a special case.
      newSegment === NOT_FOUND_SEGMENT_KEY ||
      oldRenderTree.segment === NOT_FOUND_SEGMENT_KEY
    ) {
      return null
    }
    return createRenderTreeOnNavigation(
      navigatedAt,
      newRouteTree,
      freshness,
      seedDynamicStaleAt,
      parentNeedsDynamicRequest,
      accumulation,
      map,
      restrictToShell,
      preparedAt
    )
  }

  const newSlots = newRouteTree.slots

  let shouldRefreshDynamicData: boolean = false
  switch (freshness) {
    case FreshnessPolicy.Default:
    case FreshnessPolicy.Prepare:
    case FreshnessPolicy.CommitPrepared:
    case FreshnessPolicy.HistoryTraversal:
    case FreshnessPolicy.Hydration:
    case FreshnessPolicy.Gesture:
      shouldRefreshDynamicData = false
      break
    case FreshnessPolicy.RefreshAll:
    case FreshnessPolicy.HMRRefresh:
      shouldRefreshDynamicData = true
      break
    default:
      freshness satisfies never
      break
  }

  const isLeafSegment = newSlots === null

  // Get the data for this segment. Since it was part of the previous route,
  // usually we just reuse the data from the old render tree. If the params
  // changed, or during a refresh or revalidation, consult the prefetch cache
  // or response seed instead.
  let newRenderTree: RouteTree<CacheNode>
  let needsDynamicRequest: boolean
  const paramsChange = compareParams(
    oldRenderTree.varyPath,
    newRouteTree.varyPath
  )
  if (paramsChange !== ParamsChange.None) {
    // Path params are part of LayoutRouter's React key, so changing one
    // remounts this segment and everything below it. Generate a new bfcacheId
    // to match. Search params aren't part of the key, so a page whose search
    // params changed keeps its existing id.
    let bfcacheId: number
    if (paramsChange === ParamsChange.PathParam) {
      bfcacheId = generateBFCacheId(freshness)
    } else {
      bfcacheId = oldRenderTree.data.bfcacheId
    }
    switch (freshness) {
      case FreshnessPolicy.Default:
      case FreshnessPolicy.Prepare:
      case FreshnessPolicy.CommitPrepared:
      case FreshnessPolicy.Gesture: {
        // If the existing data didn't read any of the params that changed, we
        // can keep using it. Refreshes always fetch new data, and back/forward
        // navigations restore the entry from the BFCache instead.
        const oldCacheNode = oldRenderTree.data
        if (
          !didReadChangedParam(
            oldRenderTree.varyPath,
            newRouteTree.varyPath,
            oldCacheNode.varyParams
          )
        ) {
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
          break
        }
        // Intentional fallthrough
      }
      case FreshnessPolicy.Hydration:
      case FreshnessPolicy.HistoryTraversal:
      case FreshnessPolicy.RefreshAll:
      case FreshnessPolicy.HMRRefresh: {
        const result = createRenderTreeForSegment(
          navigatedAt,
          newRouteTree,
          freshness,
          seedDynamicStaleAt,
          bfcacheId,
          map,
          restrictToShell,
          preparedAt
        )
        newRenderTree = result.node
        needsDynamicRequest = result.needsDynamicRequest
        break
      }
    }

    // A param change mostly acts the same as a refresh, except it does
    // trigger a scroll. A path param change remounts the segment, so it's a
    // scroll target even if it's not a leaf. A search param change only
    // affects the page.
    if (isLeafSegment || paramsChange === ParamsChange.PathParam) {
      accumulateScrollRef(freshness, newRenderTree.data, accumulation)
    }
  } else if (
    shouldRefreshDynamicData ||
    // During a same-page navigation, we always refetch the page segments
    (isLeafSegment && isSamePageNavigation)
  ) {
    // This is a refresh of an existing segment. Ignore the existing render
    // tree and create a new one.
    const result = createRenderTreeForSegment(
      navigatedAt,
      newRouteTree,
      freshness,
      seedDynamicStaleAt,
      // Refreshing data preserves the identity of the active segment.
      oldRenderTree.data.bfcacheId,
      map,
      restrictToShell,
      preparedAt
    )
    newRenderTree = result.node
    needsDynamicRequest = result.needsDynamicRequest

    // Carry forward the old node's scrollRef. This preserves scroll intent
    // when a prior navigation's render tree is replaced by a refresh before
    // the scroll handler has had a chance to fire — e.g. when router.push()
    // and router.refresh() are called in the same startTransition batch.
    newRenderTree.data.scrollRef = oldRenderTree.data.scrollRef
  } else {
    // This segment appears in both the old and new routes. Reuse the existing
    // data without triggering a request.
    // TODO: Consider adding a fast path where if this segment is unchanged and
    // all of its children are unchanged, we return the exact same RenderTree
    // object. Reusing the exact previous object gives React more of a chance to
    // bail out of rendering.
    newRenderTree = createRenderTree(newRouteTree, oldRenderTree.data)
    needsDynamicRequest = false
  }

  // During a refresh navigation, there's a special case that happens when
  // entering a "default" slot. The default slot may not be part of the
  // current route; it may have been reused from an older route. If so,
  // we need to fetch its data from the old route's URL rather than current
  // route's URL. Keep track of this as we traverse the tree.
  const maybeRefreshState = newRouteTree.refreshState
  const refreshState =
    maybeRefreshState !== undefined && maybeRefreshState !== null
      ? // This segment is not present in the current route. Track its
        // refresh URL as we continue traversing the tree.
        maybeRefreshState
      : // Inherit the refresh URL from the parent.
        parentRefreshState
  newRenderTree.refreshState = refreshState

  // If this segment itself needs to fetch new data from the server, then by
  // definition it is being refreshed. Track its refresh URL so we know which
  // URL to request the data from.
  if (needsDynamicRequest && refreshState !== null) {
    accumulateRefreshUrl(accumulation, refreshState)
  }

  // As we diff the trees, we may sometimes modify (copy-on-write, not mutate)
  // the Route Tree that was returned by the server — for example, in the case
  // of default parallel routes, we preserve the currently active segment. To
  // avoid mutating the original tree, we clone the router state children along
  // the return path.
  let patchedRouterStateChildren: {
    [parallelRouteKey: string]: FlightRouterState
  } = {}
  let taskChildren = null

  // Most navigations require a request to fetch additional data from the
  // server, either because the data was not already prefetched, or because the
  // target route contains dynamic data that cannot be prefetched.
  //
  // However, if the target route is fully static, and it's already completely
  // loaded into the segment cache, then we can skip the server request.
  //
  // This starts off as `false`, and is set to `true` if any of the child
  // routes requires a dynamic request.
  let childNeedsDynamicRequest = false
  // As we traverse the children, we'll construct a FlightRouterState that can
  // be sent to the server to request the dynamic data. If it turns out that
  // nothing in the subtree is dynamic (i.e. childNeedsDynamicRequest is false
  // at the end), then this will be discarded.
  // TODO: We can probably optimize the format of this data structure to only
  // include paths that are dynamic. Instead of reusing the
  // FlightRouterState type.
  let dynamicRequestTreeChildren: {
    [parallelRouteKey: string]: FlightRouterState
  } = {}

  if (newSlots !== null) {
    const oldRenderTreeSlots = oldRenderTree.slots

    const newRenderTreeSlots = new Map<string, RouteTree<CacheNode>>()
    newRenderTree.slots = newRenderTreeSlots
    taskChildren = new Map()
    for (let [parallelRouteKey, newRouteTreeChild] of newSlots) {
      const oldRenderTreeChild = oldRenderTreeSlots?.get(parallelRouteKey)
      if (oldRenderTreeChild === undefined) {
        // This should never happen, but if it does, it suggests a malformed
        // server response. Trigger a full-page navigation.
        return null
      }

      const oldSegmentChild = oldRenderTreeChild.segment
      const newSegmentChild = newRouteTreeChild.segment
      if (
        // Skip this branch during a history traversal. We restore the tree that
        // was stashed in the history entry as-is.
        freshness !== FreshnessPolicy.HistoryTraversal &&
        newSegmentChild === DEFAULT_SEGMENT_KEY &&
        oldSegmentChild !== DEFAULT_SEGMENT_KEY &&
        // The active segment was rendered with this layout's params. If a
        // path param changed, we can't keep it. Use the default segment from
        // the server instead.
        paramsChange !== ParamsChange.PathParam
      ) {
        // This is a "default" segment. These are never sent by the server during
        // a soft navigation; instead, the client reuses whatever segment was
        // already active in that slot on the previous route.
        newRouteTreeChild = reuseActiveSegmentInDefaultSlot(
          oldRootRefreshState,
          oldRenderTreeChild
        )
      }

      const taskChild = updateRenderTreeOnNavigation(
        navigatedAt,
        oldRenderTreeChild,
        newRouteTreeChild,
        freshness,
        seedDynamicStaleAt,
        isSamePageNavigation,
        parentNeedsDynamicRequest || needsDynamicRequest,
        oldRootRefreshState,
        refreshState,
        accumulation,
        map,
        restrictToShell,
        preparedAt
      )

      if (taskChild === null) {
        // One of the child tasks discovered a change to the root layout.
        // Immediately unwind from this recursive traversal. This will trigger a
        // full-page navigation.
        return null
      }

      // Recursively propagate up the child tasks.
      taskChildren.set(parallelRouteKey, taskChild)
      newRenderTreeSlots.set(parallelRouteKey, taskChild.node)

      // The child tree's route state may be different from the prefetched
      // route sent by the server. We need to clone it as we traverse back up
      // the tree.
      const taskChildRoute = taskChild.route
      patchedRouterStateChildren[parallelRouteKey] = taskChildRoute

      const dynamicRequestTreeChild = taskChild.dynamicRequestTree
      if (dynamicRequestTreeChild !== null) {
        // Something in the child tree is dynamic.
        childNeedsDynamicRequest = true
        dynamicRequestTreeChildren[parallelRouteKey] = dynamicRequestTreeChild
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

/**
 * Assigns a ScrollRef to a new CacheNode so the scroll handler knows to
 * scroll to it after navigation. All new segments in the same navigation
 * share the same ScrollRef — the first segment to scroll consumes it,
 * preventing others from also scrolling.
 *
 * Scroll handlers fire in layout effect order (children first), so when the
 * whole route commits at once, the page wins. When a loading boundary
 * suspends the page, the page's handler hasn't mounted yet; the nearest new
 * ancestor scrolls instead, bringing the loading fallback into view. The
 * topmost new segment's handler always renders outside the loading boundary
 * that wraps it, so some handler can always scroll immediately.
 *
 * Called for newly entered segments, for segments whose path params changed,
 * and for pages whose search params changed (even if their data was
 * reused). Refreshes keep the existing scroll ref.
 *
 * Skipped during hydration (initial render should not scroll) and
 * history traversal (scroll restoration is handled separately).
 *
 * The head passes through here as a leaf too; its `scrollRef` is never read
 * (only LayoutRouter reads one), and the page leaf sets the same shared ref.
 */
function accumulateScrollRef(
  freshness: FreshnessPolicy,
  cacheNode: CacheNode,
  accumulation: NavigationRequestAccumulation
): void {
  switch (freshness) {
    case FreshnessPolicy.Default:
    case FreshnessPolicy.Prepare:
    case FreshnessPolicy.CommitPrepared:
    case FreshnessPolicy.Gesture:
    case FreshnessPolicy.RefreshAll:
    case FreshnessPolicy.HMRRefresh:
      if (accumulation.scrollRef === null) {
        accumulation.scrollRef = { current: true, hashFragment: null }
      }
      cacheNode.scrollRef = accumulation.scrollRef
      break
    case FreshnessPolicy.Hydration:
      // Initial render — no scroll.
      break
    case FreshnessPolicy.HistoryTraversal:
      // Back/forward — scroll restoration is handled separately.
      break
    default:
      freshness satisfies never
      break
  }
}

function createRenderTreeOnNavigation(
  navigatedAt: number,
  newRouteTree: RouteTree<RSCSegmentData | null>,
  freshness: FreshnessPolicy,
  seedDynamicStaleAt: number,
  parentNeedsDynamicRequest: boolean,
  accumulation: NavigationRequestAccumulation,
  map: CacheMap<SegmentCacheEntry>,
  // Instant Navigation Testing API only — restricts segment reads to shell
  // entries. Always false outside the testing API. See navigation-testing-lock.
  restrictToShell: boolean,
  // When freshness is CommitPrepared, the time the prepare phase started.
  // Null for all other navigations.
  preparedAt: number | null
): NavigationTask {
  // Same traversal as updateRenderTreeOnNavigation, but simpler. We switch to this
  // path once we reach the part of the tree that was not in the previous route.
  // We don't need to diff against the old tree, we just need to create a new
  // one. We also don't need to worry about any refresh-related logic.
  //
  // For the most part, this is a subset of updateRenderTreeOnNavigation, so any
  // change that happens in this function likely needs to be applied to that
  // one, too. However there are some places where the behavior intentionally
  // diverges, which is why we keep them separate.

  const newSlots = newRouteTree.slots

  const result = createRenderTreeForSegment(
    navigatedAt,
    newRouteTree,
    freshness,
    seedDynamicStaleAt,
    // This segment was not part of the previous route, so mint a fresh
    // bfcacheId.
    generateBFCacheId(freshness),
    map,
    restrictToShell,
    preparedAt
  )
  const newRenderTree = result.node
  const needsDynamicRequest = result.needsDynamicRequest

  accumulateScrollRef(freshness, newRenderTree.data, accumulation)

  let patchedRouterStateChildren: {
    [parallelRouteKey: string]: FlightRouterState
  } = {}
  let taskChildren = null

  let childNeedsDynamicRequest = false
  let dynamicRequestTreeChildren: {
    [parallelRouteKey: string]: FlightRouterState
  } = {}

  if (newSlots !== null) {
    const newRenderTreeSlots = new Map<string, RouteTree<CacheNode>>()
    newRenderTree.slots = newRenderTreeSlots
    taskChildren = new Map()
    for (const [parallelRouteKey, newRouteTreeChild] of newSlots) {
      const taskChild = createRenderTreeOnNavigation(
        navigatedAt,
        newRouteTreeChild,
        freshness,
        seedDynamicStaleAt,
        parentNeedsDynamicRequest || needsDynamicRequest,
        accumulation,
        map,
        restrictToShell,
        preparedAt
      )

      taskChildren.set(parallelRouteKey, taskChild)
      newRenderTreeSlots.set(parallelRouteKey, taskChild.node)

      const taskChildRoute = taskChild.route
      patchedRouterStateChildren[parallelRouteKey] = taskChildRoute

      const dynamicRequestTreeChild = taskChild.dynamicRequestTree
      if (dynamicRequestTreeChild !== null) {
        childNeedsDynamicRequest = true
        dynamicRequestTreeChildren[parallelRouteKey] = dynamicRequestTreeChild
      } else {
        dynamicRequestTreeChildren[parallelRouteKey] = taskChildRoute
      }
    }
  }

  // This route is not part of the current tree, so there's no reason to
  // track the refresh URL.
  const refreshState = null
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

// Converts a route tree node into the router state the client sends back to
// the server. Page nodes carry their rendered search in its own slot.
function createRouterStateForSegment(
  routeTree: RouteTree<RSCSegmentData | null>,
  children: { [parallelRouteKey: string]: FlightRouterState },
  refreshState: RefreshState | null
): FlightRouterState {
  const routerState: FlightRouterState = [
    routeTree.segment,
    children,
    refreshState !== null
      ? [refreshState.canonicalUrl, refreshState.renderedSearch]
      : null,
    null,
    routeTree.prefetchHints,
  ]
  if (routeTree.segment === PAGE_SEGMENT_KEY) {
    const renderedSearch = getRenderedSearchFromVaryPath(routeTree.varyPath)
    if (renderedSearch !== null) {
      routerState[5] = renderedSearch
    }
  }
  return routerState
}

function patchRouterStateWithNewChildren(
  baseRouterState: FlightRouterState,
  newChildren: { [parallelRouteKey: string]: FlightRouterState }
): FlightRouterState {
  const clone: FlightRouterState = [baseRouterState[0], newChildren]
  // Based on equivalent logic in apply-router-state-patch-to-tree, but should
  // confirm whether we need to copy all of these fields. Not sure the server
  // ever sends, e.g. the refetch marker.
  if (2 in baseRouterState) {
    clone[2] = baseRouterState[2]
  }
  if (3 in baseRouterState) {
    clone[3] = baseRouterState[3]
  }
  if (4 in baseRouterState) {
    clone[4] = baseRouterState[4]
  }
  if (5 in baseRouterState) {
    clone[5] = baseRouterState[5]
  }
  return clone
}

function createDynamicRequestTree(
  newRouterState: FlightRouterState,
  dynamicRequestTreeChildren: Record<string, FlightRouterState>,
  needsDynamicRequest: boolean,
  childNeedsDynamicRequest: boolean,
  parentNeedsDynamicRequest: boolean
): FlightRouterState | null {
  // Create a FlightRouterState that instructs the server how to render the
  // requested segment.
  //
  // Or, if neither this segment nor any of the children require a new data,
  // then we return `null` to skip the request.
  let dynamicRequestTree: FlightRouterState | null = null
  if (needsDynamicRequest) {
    dynamicRequestTree = patchRouterStateWithNewChildren(
      newRouterState,
      dynamicRequestTreeChildren
    )
    // The "refetch" marker is set on the top-most segment that requires new
    // data. We can omit it if a parent was already marked.
    if (!parentNeedsDynamicRequest) {
      dynamicRequestTree[3] = 'refetch'
    }
  } else if (childNeedsDynamicRequest) {
    // This segment does not request new data, but at least one of its
    // children does.
    dynamicRequestTree = patchRouterStateWithNewChildren(
      newRouterState,
      dynamicRequestTreeChildren
    )
  } else {
    dynamicRequestTree = null
  }
  return dynamicRequestTree
}

function accumulateRefreshUrl(
  accumulation: NavigationRequestAccumulation,
  refreshState: RefreshState
) {
  // This is a refresh navigation, and we're inside a "default" slot that's
  // not part of the current route; it was reused from an older route. In
  // order to get fresh data for this reused route, we need to issue a
  // separate request using the old route's URL.
  //
  // Track these extra URLs in the accumulated result. Later, we'll construct
  // an appropriate request for each unique URL in the final set. The reason
  // we don't do it immediately here is so we can deduplicate multiple
  // instances of the same URL into a single request. See
  // listenForDynamicRequest for more details.
  const refreshUrl = refreshState.canonicalUrl
  const separateRefreshUrls = accumulation.separateRefreshUrls
  if (separateRefreshUrls === null) {
    accumulation.separateRefreshUrls = new Set([refreshUrl])
  } else {
    separateRefreshUrls.add(refreshUrl)
  }
}

function reuseActiveSegmentInDefaultSlot(
  oldRootRefreshState: RefreshState,
  oldRenderTree: RouteTree<CacheNode>
): RouteTree<RSCSegmentData | null> {
  // This is a "default" segment. These are never sent by the server during a
  // soft navigation; instead, the client reuses whatever segment was already
  // active in that slot on the previous route. This means if we later need to
  // refresh the segment, it will have to be refetched from the previous route's
  // URL. We store the refresh context on the active render tree.

  let reusedUrl: string
  let reusedRenderedSearch: NormalizedSearch
  const oldRefreshState = oldRenderTree.refreshState
  if (oldRefreshState !== null) {
    // This segment was already reused from an even older route. Keep its
    // existing URL and refresh state.
    reusedUrl = oldRefreshState.canonicalUrl
    reusedRenderedSearch = oldRefreshState.renderedSearch
  } else {
    // Since this route didn't already have a refresh state, it must have been
    // reachable from the root of the old route. So we use the refresh state
    // that represents the old route.
    reusedUrl = oldRootRefreshState.canonicalUrl
    reusedRenderedSearch = oldRootRefreshState.renderedSearch
  }

  const reusedRouteTree = rebaseInactiveRouteTree(oldRenderTree)
  reusedRouteTree.refreshState = {
    canonicalUrl: reusedUrl,
    renderedSearch: reusedRenderedSearch,
  }
  return reusedRouteTree
}

function createRenderTree(
  routeTree: RouteTree<RSCSegmentData | null>,
  cacheNode: CacheNode
): RouteTree<CacheNode> {
  return {
    requestKey: routeTree.requestKey,
    segment: routeTree.segment,
    shellVaryPath: routeTree.shellVaryPath,
    refreshState: null,
    data: cacheNode,
    varyPath: routeTree.varyPath,
    slots: null,
    prefetchHints: routeTree.prefetchHints,
  }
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
): { node: RouteTree<CacheNode>; needsDynamicRequest: boolean } {
  // Construct an owned render tree using data from the BFCache, the client's
  // Segment Cache, or seeded from a server response.
  //
  // If there's a cache miss, or if we only have a partial hit, we'll render
  // the partial state immediately, and spawn a request to the server to fill
  // in the missing data.
  //
  // If the segment is fully cached on the client already, we can omit this
  // segment from the server request.
  //
  // If we already have a dynamic data response associated with this navigation,
  // as in the case of a Server Action-initiated redirect or refresh, we may
  // also be able to use that data without spawning a new request. (This is
  // referred to as the "seed" data.)

  const seedData = tree.data
  const seedRsc = seedData !== null ? seedData.rsc : null
  const seedVaryParams = seedData !== null ? seedData.varyParams : null

  // During certain kinds of navigations, we may be able to render from
  // the BFCache.
  switch (freshness) {
    case FreshnessPolicy.CommitPrepared: {
      // Reuse the data seeded by the prepare phase, even if it's stale,
      // including any segments whose dynamic data is still streaming in.
      if (process.env.__NEXT_PREPARE_NAVIGATION && preparedAt !== null) {
        //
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
          const dropPrefetchRsc = didBFCacheEntryRscResolve(preparedEntry)
          return {
            node: createRenderTree(
              tree,
              createCacheNode(
                preparedEntry.rsc,
                dropPrefetchRsc ? null : preparedEntry.prefetchRsc,
                preparedEntry.varyParams,
                bfcacheId
              )
            ),
            needsDynamicRequest: false,
          }
        }
      }
      // Nothing was seeded by the prepare phase. Proceed like a regular
      // navigation.
      // Intentional fallthrough
    }
    case FreshnessPolicy.Default:
    case FreshnessPolicy.Prepare: {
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
        return {
          node: createRenderTree(
            tree,
            createCacheNode(
              bfcacheEntry.rsc,
              bfcacheEntry.prefetchRsc,
              bfcacheEntry.varyParams,
              bfcacheId
            )
          ),
          needsDynamicRequest: false,
        }
      }
      break
    }
    case FreshnessPolicy.Hydration: {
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
      const cacheNode = createCacheNode(
        seedRsc,
        null,
        seedVaryParams,
        bfcacheId
      )
      writeToBFCache(now, tree.varyPath, cacheNode, dynamicStaleAt)
      return {
        node: createRenderTree(tree, cacheNode),
        needsDynamicRequest: false,
      }
    }
    case FreshnessPolicy.HistoryTraversal:
      const bfcacheEntry = readFromBFCache(tree.varyPath)
      if (bfcacheEntry !== null) {
        // Only show prefetched data if the dynamic data is still pending. This
        // avoids a flash back to the prefetch state in a case where it's highly
        // likely to have already streamed in.
        const dropPrefetchRsc = didBFCacheEntryRscResolve(bfcacheEntry)
        // Restore the bfcacheId from the cached entry so that back/forward
        // navigations preserve the original id, regardless of whether
        // `cacheComponents` Activity preservation is enabled.
        return {
          node: createRenderTree(
            tree,
            createCacheNode(
              bfcacheEntry.rsc,
              dropPrefetchRsc ? null : bfcacheEntry.prefetchRsc,
              bfcacheEntry.varyParams,
              bfcacheEntry.bfcacheId
            )
          ),
          needsDynamicRequest: false,
        }
      }
      break
    case FreshnessPolicy.RefreshAll:
    case FreshnessPolicy.HMRRefresh:
    case FreshnessPolicy.Gesture:
      // Don't consult the BFCache.
      break
    default:
      freshness satisfies never
      break
  }

  let cachedRsc: React.ReactNode | null = null
  let isCachedRscPartial: boolean = true
  let cachedVaryParams: VaryParams | null = null

  const segmentEntry = readSegmentCacheEntryForNavigation(
    now,
    map,
    tree.varyPath,
    restrictToShell
  )
  if (segmentEntry !== null) {
    switch (segmentEntry.status) {
      case EntryStatus.Fulfilled: {
        // Happy path: a cache hit
        cachedRsc = segmentEntry.rsc
        isCachedRscPartial =
          segmentEntry.completeness !== Completeness.FullyComplete
        cachedVaryParams = segmentEntry.varyParams
        break
      }
      case EntryStatus.Pending: {
        // We haven't received data for this segment yet, but there's already
        // an in-progress request. Since it's extremely likely to arrive
        // before the dynamic data response, we might as well use it.
        const promiseForFulfilledEntry = waitForSegmentCacheEntry(segmentEntry)
        cachedRsc = promiseForFulfilledEntry.then((entry) =>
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
        break
      }
      case EntryStatus.Empty:
      case EntryStatus.Rejected: {
        break
      }
      default: {
        segmentEntry satisfies never
        break
      }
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

  // A partial state to show immediately while we wait for the final data to
  // arrive. If `rsc` is already a complete value (not partial), or if we
  // don't have any useful partial state, this will be `null`.
  let prefetchRsc: React.ReactNode | null
  // The final, resolved segment data. If the data is missing, this will be a
  // promise that resolves to the eventual data. A resolved value of `null`
  // means the data failed to load; the LayoutRouter will suspend indefinitely
  // until the router updates again (refer to finishNavigationTask).
  let rsc: React.ReactNode | null
  // The source of the params `rsc` depends on. A server response or a
  // fulfilled segment cache entry carries one; a deferred `rsc` gets its
  // source when the response arrives (finishPendingCacheNode).
  let varyParams: VaryParams | null
  let doesSegmentNeedDynamicRequest: boolean

  if (seedRsc !== null) {
    // We already have a dynamic server response for this segment.
    if (isCachedRscPartial) {
      // The seed data may still be streaming in, so it's worth showing the
      // partial cached state in the meantime.
      prefetchRsc = cachedRsc
      rsc = seedRsc
      varyParams = seedVaryParams
    } else {
      // We already have a completely cached segment. Ignore the seed data,
      // which may still be streaming in. This shouldn't happen in the normal
      // case because the client will inform the server which segments are
      // already fully cached, and the server will skip rendering them.
      prefetchRsc = null
      rsc = cachedRsc
      varyParams = cachedVaryParams
    }
    doesSegmentNeedDynamicRequest = false
  } else {
    if (isCachedRscPartial) {
      // The cached data contains dynamic holes, or it's missing entirely. We'll
      // show the partial state immediately (if available), and stream in the
      // final data.
      //
      // Create a pending promise that we can later write to when the
      // data arrives from the server.
      prefetchRsc = cachedRsc
      rsc = createDeferredRsc()
      varyParams = null
    } else {
      // The data is fully cached.
      prefetchRsc = null
      rsc = cachedRsc
      varyParams = cachedVaryParams
    }
    doesSegmentNeedDynamicRequest = isCachedRscPartial
  }

  // Now that we're creating a new segment, write its data to the BFCache. A
  // subsequent back/forward navigation will reuse this same data, until or
  // unless it's cleared by a refresh/revalidation.
  //
  // Skip BFCache writes for optimistic navigations since they are transient
  // and will be replaced by the canonical navigation.
  const cacheNode = createCacheNode(rsc, prefetchRsc, varyParams, bfcacheId)
  if (freshness !== FreshnessPolicy.Gesture) {
    writeToBFCache(now, tree.varyPath, cacheNode, dynamicStaleAt)
  }

  return {
    node: createRenderTree(tree, cacheNode),
    // TODO: We should store this field on the CacheNode itself. I think we can
    // probably unify NavigationTask, CacheNode, and DeferredRsc into a
    // single type. Or at least CacheNode and DeferredRsc.
    needsDynamicRequest: doesSegmentNeedDynamicRequest,
  }
}

// Whether the dynamic response for a BFCache entry was received. Technically,
// this doesn't mean all the dynamic data has fully streamed in, only that
// _some_ of it was received. But as a heuristic, we assume the rest will stream
// in quickly, so it's better to skip the prefetch state than to flash back to
// it.
function didBFCacheEntryRscResolve(entry: BFCacheEntry): boolean {
  const rsc = entry.rsc
  return !isDeferredRsc(rsc) || rsc.status !== 'pending'
}

function createCacheNode(
  rsc: React.ReactNode | null,
  prefetchRsc: React.ReactNode | null,
  varyParams: VaryParams | null,
  bfcacheId: number,
  scrollRef: ScrollRef | null = null
): CacheNode {
  return {
    rsc,
    prefetchRsc,
    varyParams,
    scrollRef,
    bfcacheId,
  }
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

/**
 * Called when a retry is abandoned because the URL changed since the navigation
 * that mismatched. That mismatch says nothing about the new URL, so it must not
 * count towards the hard retry limit.
 */
export function resetNavigationMismatch(): void {
  previousNavigationDidMismatch = false
}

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
    primaryUrl,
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
  primaryUrl: URL,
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

  switch (exitStatus) {
    case NavigationTaskExitStatus.Canceled: {
      // This navigation was superseded and its request aborted. Its cache nodes
      // may already be reused by the newer navigation, so leave them untouched
      // for the newer request to fulfill. If the tree was abandoned entirely,
      // it can be garbage collected along with its unresolved promises. We do
      // not retry or hard-navigate.
      return
    }
    case NavigationTaskExitStatus.Done: {
      // The task has completely finished. There's no missing data. Exit.
      previousNavigationDidMismatch = false
      return
    }
    case NavigationTaskExitStatus.SoftRetry: {
      // Some data failed to finish loading. Trigger a soft retry that re-fetches
      // the tree's dynamic data.
      // TODO: As an extra precaution against soft retry loops, consider
      // tracking whether a navigation was itself triggered by a retry. If two
      // happen in a row, fall back to a hard retry.
      const isHardRetry = false
      const primaryRequestResult = await primaryRequestPromise
      dispatchRetryDueToTreeMismatch(
        isHardRetry,
        primaryUrl,
        primaryRequestResult.url,
        nextUrl,
        primaryRequestResult.seed,
        navigation,
        routeCacheEntry,
        navigateType,
        FreshnessPolicy.RefreshAll
      )
      return
    }
    case NavigationTaskExitStatus.RedirectRetry: {
      // The route matched, but the request was redirected, so we committed the
      // wrong canonical URL. Re-resolve the route to invalidate the now-stale
      // route cache and correct the URL — but reuse the data we already received
      // (HistoryTraversal) instead of re-fetching it. See issue #95195.
      const isHardRetry = false
      const primaryRequestResult = await primaryRequestPromise
      dispatchRetryDueToTreeMismatch(
        isHardRetry,
        primaryUrl,
        primaryRequestResult.url,
        nextUrl,
        primaryRequestResult.seed,
        navigation,
        routeCacheEntry,
        navigateType,
        FreshnessPolicy.HistoryTraversal
      )
      return
    }
    case NavigationTaskExitStatus.InactiveSearchRetry: {
      const primaryRequestResult = await primaryRequestPromise
      const primarySeed = primaryRequestResult.seed
      if (previousNavigationDidMismatch || primarySeed === null) {
        // Fall back to an MPA navigation, to prevent a retry loop.
        const isHardRetry = true
        dispatchRetryDueToTreeMismatch(
          isHardRetry,
          primaryUrl,
          primaryRequestResult.url,
          nextUrl,
          primarySeed,
          navigation,
          routeCacheEntry,
          navigateType,
          FreshnessPolicy.RefreshAll
        )
        return
      }
      retryWithUpdatedInactiveSearch(
        navigation,
        primaryUrl,
        primaryRequestResult.url,
        nextUrl,
        primarySeed.renderedSearch,
        navigateType
      )
      return
    }
    case NavigationTaskExitStatus.HardRetry: {
      // Some data failed to finish loading in a non-recoverable way, such as a
      // network error. Trigger an MPA navigation.
      //
      // Hard navigating/refreshing is how we prevent an infinite retry loop
      // caused by a network error — when the network fails, we fall back to the
      // browser behavior for offline navigations. In the future, Next.js may
      // introduce its own custom handling of offline navigations, but that
      // doesn't exist yet.
      const isHardRetry = true
      const primaryRequestResult = await primaryRequestPromise
      dispatchRetryDueToTreeMismatch(
        isHardRetry,
        primaryUrl,
        primaryRequestResult.url,
        nextUrl,
        primaryRequestResult.seed,
        navigation,
        routeCacheEntry,
        navigateType,
        FreshnessPolicy.RefreshAll
      )
      return
    }
    default: {
      return exitStatus satisfies never
    }
  }
}

function waitForRequestsToFinish(
  primaryRequestPromise: ReturnType<typeof fetchMissingDynamicData>,
  refreshRequestPromises: Array<
    ReturnType<typeof fetchMissingDynamicData>
  > | null
) {
  // Custom async combinator logic. This could be replaced by Promise.any but
  // we don't assume that's available.
  //
  // Each promise resolves once the server responsds and the data is written
  // into the render tree. Resolve the combined promise once all the
  // requests finish.
  //
  // Or, resolve as soon as one of the requests fails, without waiting for the
  // others to finish.
  return new Promise<NavigationTaskExitStatus>((resolve) => {
    const onFulfill = (result: { exitStatus: NavigationTaskExitStatus }) => {
      if (result.exitStatus === NavigationTaskExitStatus.Done) {
        remainingCount--
        if (remainingCount === 0) {
          // All the requests finished successfully.
          resolve(NavigationTaskExitStatus.Done)
        }
      } else {
        // One of the requests failed. Exit with a failing status.
        // NOTE: It's possible for one of the requests to fail with SoftRetry
        // and a later one to fail with HardRetry. In this case, we choose to
        // retry immediately, rather than delay the retry until all the requests
        // finish. If it fails again, we will hard retry on the next
        // attempt, anyway.
        resolve(result.exitStatus)
      }
    }
    // onReject shouldn't ever be called because fetchMissingDynamicData's
    // entire body is wrapped in a try/catch. This is just defensive.
    const onReject = () => resolve(NavigationTaskExitStatus.HardRetry)

    // Attach the listeners to the promises.
    let remainingCount = 1
    primaryRequestPromise.then(onFulfill, onReject)
    if (refreshRequestPromises !== null) {
      remainingCount += refreshRequestPromises.length
      refreshRequestPromises.forEach((refreshRequestPromise) =>
        refreshRequestPromise.then(onFulfill, onReject)
      )
    }
  })
}

/**
 * An inactive parallel route is refreshed using the URL and rendered search
 * stored in its refresh state. The two can disagree: pushState and replaceState
 * update the URL without rendering, so the search that the server would render
 * for that URL isn't known until it responds. When that happens, the response
 * doesn't match the tree, even though the route is still reachable.
 *
 * Retry the refresh using the search that the server reported.
 */
function retryWithUpdatedInactiveSearch(
  navigation: RootNavigationTask,
  requestedUrl: URL,
  retryUrl: URL,
  retryNextUrl: string | null,
  renderedSearch: string,
  navigateType: 'push' | 'replace'
): void {
  const renderedSearchByUrl = new Map<string, string>()
  collectUpdatedInactiveSearch(navigation.tree, renderedSearchByUrl)
  const updatedTree = updateInactiveRenderedSearch(
    navigation.tree.route,
    renderedSearchByUrl
  )

  previousNavigationDidMismatch = true
  dispatchServerPatch(
    navigation,
    requestedUrl,
    retryUrl,
    retryNextUrl,
    // Like a regular refresh, seed the navigation with the tree alone. All the
    // data is requested again.
    createNavigationSeed(
      Date.now(),
      updatedTree,
      null,
      null,
      true,
      null,
      renderedSearch,
      null,
      UnknownDynamicStaleTime
    ),
    false,
    navigateType,
    FreshnessPolicy.RefreshAll,
    // The user didn't navigate, so changing the search of an inactive page
    // must not scroll to it.
    ScrollBehavior.NoScroll
  )
}

function collectUpdatedInactiveSearch(
  task: NavigationTask,
  renderedSearchByUrl: Map<string, string>
): void {
  const refreshState = task.node.refreshState
  if (task.updatedInactiveSearch !== null && refreshState !== null) {
    renderedSearchByUrl.set(
      refreshState.canonicalUrl,
      task.updatedInactiveSearch
    )
  }
  if (task.children !== null) {
    for (const child of task.children.values()) {
      collectUpdatedInactiveSearch(child, renderedSearchByUrl)
    }
  }
}

// Returns the same object if nothing changed.
function updateInactiveRenderedSearch(
  tree: FlightRouterState,
  renderedSearchByUrl: Map<string, string>
): FlightRouterState {
  const children = tree[1]
  let newChildren: { [parallelRouteKey: string]: FlightRouterState } | null =
    null
  for (const parallelRouteKey in children) {
    const child = children[parallelRouteKey]
    const newChild = updateInactiveRenderedSearch(child, renderedSearchByUrl)
    if (newChild !== child) {
      if (newChildren === null) {
        newChildren = { ...children }
      }
      newChildren[parallelRouteKey] = newChild
    }
  }

  const refreshState = tree[2] ?? null
  if (refreshState !== null) {
    const [url, oldRenderedSearch] = refreshState
    const renderedSearch = renderedSearchByUrl.get(url)
    if (renderedSearch !== undefined && renderedSearch !== oldRenderedSearch) {
      const clone = patchRouterStateWithNewChildren(
        tree,
        newChildren ?? children
      )
      clone[2] = [url, renderedSearch]
      return clone
    }
  }
  return newChildren !== null
    ? patchRouterStateWithNewChildren(tree, newChildren)
    : tree
}

function dispatchRetryDueToTreeMismatch(
  isHardRetry: boolean,
  // The URL the navigation requested. Differs from `retryUrl` if the server
  // redirected.
  requestedUrl: URL,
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

  dispatchServerPatch(
    navigation,
    requestedUrl,
    retryUrl,
    retryNextUrl,
    seed,
    isHardRetry,
    originalNavigateType,
    retryFreshnessPolicy,
    ScrollBehavior.Default
  )
}

function dispatchServerPatch(
  navigation: RootNavigationTask,
  requestedUrl: URL,
  retryUrl: URL,
  retryNextUrl: string | null,
  seed: NavigationSeed | null,
  isHardRetry: boolean,
  originalNavigateType: 'push' | 'replace',
  freshnessPolicy: ServerPatchAction['freshnessPolicy'],
  scrollBehavior: ScrollBehavior
) {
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
    type: ACTION_SERVER_PATCH,
    previousTree: baseTree,
    requestedUrl,
    url: retryUrl,
    nextUrl: retryNextUrl,
    seed,
    mpa: isHardRetry,
    navigateType: retryNavigateType,
    freshnessPolicy,
    scrollBehavior,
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
): Promise<{
  exitStatus: NavigationTaskExitStatus
  url: URL
  seed: NavigationSeed | null
}> {
  try {
    const result = await fetchServerResponse(url, {
      flightRouterState: dynamicRequestTree,
      nextUrl,
      isHmrRefresh: freshnessPolicy === FreshnessPolicy.HMRRefresh,
      signal,
    })
    if (typeof result === 'string') {
      // fetchServerResponse will return an href to indicate that the SPA
      // navigation failed. For example, if the server triggered a hard
      // redirect, or the fetch request errored. Initiate an MPA navigation
      // to the given href.
      return {
        exitStatus: NavigationTaskExitStatus.HardRetry,
        url: new URL(result, location.origin),
        seed: null,
      }
    }
    const now = Date.now()

    const seed = createNavigationSeed(
      now,
      tree.route,
      result.transportData,
      // Navigation responses stream in incrementally, so their vary params
      // can't be drained here; they decode as null.
      null,
      result.isResponsePartial,
      // Navigation responses always include the param values in the tree, so
      // there's no pathname to parse them from (nor a need to).
      null,
      result.renderedSearch,
      null,
      result.dynamicStaleTime
    )

    // If the navigation lock is active, wait for it to be released before
    // writing the dynamic data. This allows tests to assert on the prefetched
    // UI state.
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
      ).catch(() => {
        // The cache write failed. Not fatal — the navigation completed
        // normally, we just won't write into the cache.
      })
    }

    // result.dynamicStaleTime is in seconds (from the server's `d` field).
    // Convert to an absolute timestamp using the centralized helper.
    const dynamicStaleAt = computeDynamicStaleAt(now, result.dynamicStaleTime)

    const resolvedUrl = new URL(result.canonicalUrl, location.origin)
    // If the request was redirected, the response says nothing about how the
    // server renders the URL we asked for.
    const requestHref = createHrefFromUrl(url)
    const renderedHref =
      createHrefFromUrl(resolvedUrl) === requestHref ? requestHref : null

    const didReceiveUnknownParallelRoute = writeDynamicDataIntoNavigationTask(
      tree,
      seed.root.tree,
      renderedHref,
      dynamicStaleAt,
      result.debugInfo,
      result.revealAfter
    )

    if (head !== null) {
      writeDynamicDataIntoNavigationTask(
        head,
        seed.root.head,
        renderedHref,
        dynamicStaleAt,
        result.debugInfo,
        result.revealAfter
      )
    }

    // Decide whether the navigation needs to be retried.
    //
    // - A tree mismatch (unknown parallel route) means the data is incomplete,
    //   so we soft-retry and re-fetch the whole tree.
    // - Otherwise, the navigation committed the canonical URL from the route
    //   cache entry it used (a prediction or prefetch). If the request resolved
    //   to a *different* canonical URL — e.g. a middleware/proxy redirect the
    //   prediction didn't account for — then the committed URL is wrong and the
    //   route cache it came from is no longer reliable (the redirect implies a
    //   server change the prediction couldn't know about, like logging in or
    //   out). We re-resolve the route to invalidate the stale cache and correct
    //   the browser URL, reusing the data we just received rather than
    //   re-fetching it. When the entry already reflects the redirect (e.g. a
    //   prefetch that followed it), the committed URL matches and no retry is
    //   needed. See issue #95195.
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

    const exitStatus = didReceiveUnknownParallelRoute
      ? NavigationTaskExitStatus.SoftRetry
      : didCommitWrongUrl
        ? NavigationTaskExitStatus.RedirectRetry
        : NavigationTaskExitStatus.Done

    return {
      exitStatus,
      url: resolvedUrl,
      seed,
    }
  } catch {
    if (signal?.aborted) {
      // A newer HMR refresh superseded this one and aborted its request. Treat
      // it as canceled rather than a failure, so we don't retry or
      // hard-navigate.
      return {
        exitStatus: NavigationTaskExitStatus.Canceled,
        url,
        seed: null,
      }
    }

    // This shouldn't happen because fetchServerResponse's entire body is
    // wrapped in a try/catch. If it does, though, it implies the server failed
    // to respond with any tree at all. So we must fall back to a hard retry.
    return {
      exitStatus: NavigationTaskExitStatus.HardRetry,
      url: url,
      seed: null,
    }
  }
}

function writeDynamicDataIntoNavigationTask(
  task: NavigationTask,
  serverRouteTree: RouteTree<RSCSegmentData | null>,
  // The URL that the server rendered, or null if the request was redirected.
  renderedHref: string | null,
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

  if (taskChildren !== null) {
    if (serverChildren !== null) {
      for (const [parallelRouteKey, serverRouteTreeChild] of serverChildren) {
        const taskChild = taskChildren.get(parallelRouteKey)
        if (taskChild === undefined) {
          // The server sent a child segment that the client doesn't know about.
          //
          // When we receive an unknown parallel route, we must consider it a
          // mismatch. This is unlike the case where the segment itself
          // mismatches, because multiple routes can be active simultaneously.
          // But a given layout should never have a mismatching set of
          // child slots.
          //
          // Theoretically, this should only happen in development during an HMR
          // refresh, because the set of parallel routes for a layout does not
          // change over the lifetime of a build/deployment. In production, we
          // should have already mismatched on either the build id or the segment
          // path. But as an extra precaution, we validate in prod, too.
          didReceiveUnknownParallelRoute = true
        } else {
          // Check that the response is for the route we expected: same route
          // structure and same params, including the page's search params.
          if (
            doesRouteStructureMatch(taskChild.node, serverRouteTreeChild) &&
            serverRouteTreeChild.data !== null
          ) {
            const paramsChange = compareParams(
              taskChild.node.varyPath,
              serverRouteTreeChild.varyPath
            )
            const refreshState = taskChild.node.refreshState
            if (paramsChange === ParamsChange.None) {
              // Found a match for this task. Keep traversing down the task
              // tree.
              const childDidReceiveUnknownParallelRoute =
                writeDynamicDataIntoNavigationTask(
                  taskChild,
                  serverRouteTreeChild,
                  renderedHref,
                  dynamicStaleAt,
                  debugInfo,
                  revealAfter
                )
              if (childDidReceiveUnknownParallelRoute) {
                didReceiveUnknownParallelRoute = true
              }
            } else if (
              paramsChange === ParamsChange.SearchParams &&
              refreshState !== null &&
              refreshState.canonicalUrl === renderedHref
            ) {
              // This is the response for this inactive page's own URL, but we
              // were wrong about its rendered search. Don't write the data,
              // since the task is keyed by the old search. Remember the new one
              // so we can retry with it.
              taskChild.updatedInactiveSearch = getRenderedSearchFromVaryPath(
                serverRouteTreeChild.varyPath
              )
            }
          }
        }
      }
    } else {
      if (serverChildren !== null) {
        // The server sent a child segment that the client doesn't know about.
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
    if (revealAfter !== null) {
      const resolveRsc = () => rsc.resolve(dynamicSegmentData, debugInfo)
      // Use the same callback for both outcomes: we don't expect `revealAfter`
      // to reject, but if it ever did (e.g. a connection drop mid-stream) we'd
      // still want to resolve the RSC.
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
    } else if (task.updatedInactiveSearch !== null) {
      // The inactive parallel route is still reachable, but its rendered search
      // was out of date.
      exitStatus = NavigationTaskExitStatus.InactiveSearchRetry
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

const DEFERRED = Symbol()

type PendingDeferredRsc<T> = Promise<T> & {
  status: 'pending'
  resolve: (value: T, debugInfo: Array<any> | null) => void
  reject: (error: any, debugInfo: Array<any> | null) => void
  tag: Symbol
  _debugInfo: Array<any>
}

type FulfilledDeferredRsc<T> = Promise<T> & {
  status: 'fulfilled'
  value: T
  resolve: (value: T, debugInfo: Array<any> | null) => void
  reject: (error: any, debugInfo: Array<any> | null) => void
  tag: Symbol
  _debugInfo: Array<any>
}

type RejectedDeferredRsc<T> = Promise<T> & {
  status: 'rejected'
  reason: any
  resolve: (value: T, debugInfo: Array<any> | null) => void
  reject: (error: any, debugInfo: Array<any> | null) => void
  tag: Symbol
  _debugInfo: Array<any>
}

type DeferredRsc<T extends React.ReactNode = React.ReactNode> =
  | PendingDeferredRsc<T>
  | FulfilledDeferredRsc<T>
  | RejectedDeferredRsc<T>

// This type exists to distinguish a DeferredRsc from a Flight promise. It's a
// compromise to avoid adding an extra field on every Cache Node, which would be
// awkward because the pre-PPR parts of codebase would need to account for it,
// too. We can remove it once type Cache Node type is more settled.
export function isDeferredRsc(value: any): value is DeferredRsc {
  return value && typeof value === 'object' && value.tag === DEFERRED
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
