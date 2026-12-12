import type {
  ReadonlyReducerState,
  ReducerState,
  RefreshAction,
} from '../router-reducer-types'
import { ScrollBehavior } from '../router-reducer-types'
import { navigateToKnownRoute } from '../../app-router-state'
import { createNavigationSeed } from '../../segment-cache/decode-server-response'
import {
  invalidateSegmentCacheEntries,
  segmentCacheMap,
  type RootRouteTree,
  type RouteTree,
} from '../../segment-cache/cache'
import type { CacheNode } from '../../../shared/lib/app-router-types'
import type { VaryPath } from '../../segment-cache/vary-path'
import { hasInterceptionRouteInCurrentTree } from './has-interception-route-in-current-tree'
import { FreshnessPolicy, getCurrentNavigationLock } from '../../render-tree'
import {
  invalidateBFCacheEntries,
  UnknownDynamicStaleTime,
} from '../../segment-cache/bfcache'

/**
 * Collects the vary paths of every segment in the current route's render
 * tree, including the head. A refresh only invalidates the BFCache entries
 * of these segments — the entries of other routes keep serving their cached
 * dynamic data until their stale time elapses.
 */
function collectCurrentRouteVaryPaths(
  root: RootRouteTree<CacheNode>
): VaryPath[] {
  const varyPaths: VaryPath[] = []
  const visit = (node: RouteTree<CacheNode> | null): void => {
    if (node === null) {
      return
    }
    varyPaths.push(node.varyPath)
    if (node.slots !== null) {
      for (const slot of node.slots.values()) {
        visit(slot)
      }
    }
  }
  visit(root.tree)
  visit(root.head)
  return varyPaths
}

export function refreshReducer(
  state: ReadonlyReducerState,
  action: RefreshAction
): ReducerState {
  // During a refresh, we invalidate the segment cache but not the route cache.
  // The route cache contains the tree structure (which segments exist at a
  // given URL) which doesn't change during a refresh. The segment cache
  // contains the actual RSC data which needs to be re-fetched.
  //
  // The Instant Navigation Testing API can bypass cache invalidation to
  // preserve prefetched data when refreshing after an MPA navigation. This is
  // only used for testing and is not exposed in production builds by default.
  const bypassCacheInvalidation =
    process.env.__NEXT_EXPOSE_TESTING_API && action.bypassCacheInvalidation
  if (!bypassCacheInvalidation) {
    const currentNextUrl = state.nextUrl
    const currentRoot = state.root
    invalidateSegmentCacheEntries(currentNextUrl, currentRoot)
  }
  // A full refresh has no HMR generation to cancel.
  return refreshDynamicData(state, FreshnessPolicy.RefreshAll, undefined)
}

export function refreshDynamicData(
  state: ReadonlyReducerState,
  freshnessPolicy: FreshnessPolicy.RefreshAll | FreshnessPolicy.HMRRefresh,
  signal: AbortSignal | undefined
): ReducerState {
  // During a refresh, invalidate the BFCache entries of the current route,
  // which may contain dynamic data. Entries of other routes are left alone,
  // so refreshing one route doesn't evict the cached dynamic data of the
  // routes the user has visited.
  invalidateBFCacheEntries(collectCurrentRouteVaryPaths(state.root))

  const currentNextUrl = state.nextUrl

  // We always send the last next-url, not the current when performing a dynamic
  // request. This is because we update the next-url after a navigation, but we
  // want the same interception route to be matched that used the last next-url.
  const nextUrlForRefresh = hasInterceptionRouteInCurrentTree(state.tree)
    ? state.previousNextUrl || currentNextUrl
    : null

  // A refresh is modeled as a navigation to the current URL, but where any
  // existing dynamic data (including in shared layouts) is re-fetched.
  const currentCanonicalUrl = state.canonicalUrl
  const currentUrl = new URL(currentCanonicalUrl, location.origin)
  const currentRenderedSearch = state.renderedSearch
  const currentFlightRouterState = state.tree
  const scrollBehavior = ScrollBehavior.NoScroll
  const navigationLock = getCurrentNavigationLock()

  // Create a NavigationSeed from the current FlightRouterState.
  // TODO: Eventually we will store this type directly on the state object
  // instead of reconstructing it on demand. Part of a larger series of
  // refactors to unify the various tree types that the client deals with.
  const now = Date.now()
  // TODO: Store the dynamic stale time on the top-level state so it's known
  // during restores and refreshes.
  const refreshSeed = createNavigationSeed(
    now,
    currentFlightRouterState,
    // No transport data (and so no vary params, no partiality, and no
    // pathname to parse params from) — this converts the base tree alone.
    null,
    null,
    true,
    null,
    currentRenderedSearch,
    null,
    UnknownDynamicStaleTime
  )

  // If the previous navigation hasn't pushed its history entry yet (React
  // hasn't committed its state), this refresh may commit in its place, so it
  // takes over the push. If the navigation does commit first, HistoryUpdater
  // sees that the URL already matches and replaces instead.
  const navigateType = state.pushRef.pendingPush ? 'push' : 'replace'
  return navigateToKnownRoute(
    now,
    state,
    currentUrl,
    currentCanonicalUrl,
    refreshSeed,
    currentUrl,
    currentRenderedSearch,
    state.root,
    freshnessPolicy,
    nextUrlForRefresh,
    scrollBehavior,
    navigateType,
    navigationLock,
    // A refresh is bound to the shared map.
    segmentCacheMap,
    null,
    // Refresh navigations don't use route prediction, so there's no route
    // cache entry to mark as having a dynamic rewrite on mismatch. If a
    // mismatch occurs, the retry handler will traverse the known route tree
    // to find and mark the entry.
    null,
    signal,
    // Not part of a prepared navigation.
    null
  )
}
