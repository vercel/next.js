import type { RootRouteTree } from '../segment-cache/cache'
import type { CacheNode, ScrollRef } from '../../../shared/lib/app-router-types'
import type { FlightRouterState } from '../../../shared/lib/app-router-types'
import type { NavigationSeed } from '../segment-cache/decode-server-response'
import type { FetchServerResponseResult } from './fetch-server-response'
import type { FreshnessPolicy } from '../render-tree'

/**
 * An update to the app router state. Every action carries its own reducer, plus
 * any scheduling behavior that differs from the default, so the action queue
 * doesn't need to know which actions exist. A reducer is only bundled when
 * something that creates its action is.
 */
export interface RouterAction {
  reducer(state: ReadonlyReducerState, action: this): ReducerState
  /**
   * Discard the action that's currently in progress and start this one
   * immediately, instead of waiting for the queue. Used by navigations,
   * including back/forward.
   */
  interruptsPending?: boolean
  /**
   * Update React directly with the resulting state, instead of first suspending
   * on a promise for it. Used by back/forward navigations, which must not be
   * delayed.
   */
  skipsPendingState?: boolean
  /**
   * Set by the reducer of an action that revalidated data. If the action was
   * discarded in the meantime, the queue refreshes once it's idle.
   */
  didRevalidate?: boolean
}

/**
 * Stands in for the real reducer on the server, where actions are never
 * dispatched. Use it wherever an action is created, so that the reducers are
 * left out of server bundles:
 *
 *     reducer: typeof window === 'undefined' ? noopReducer : refreshReducer
 */
export function noopReducer(state: ReadonlyReducerState): ReducerState {
  return state
}

export type RouterChangeByServerResponse = ({
  navigatedAt,
  previousTree,
  serverResponse,
}: {
  navigatedAt: number
  previousTree: FlightRouterState
  serverResponse: FetchServerResponseResult
}) => void

/**
 * Refresh triggers a refresh of the full page data.
 * - fetches the Flight data and fills rsc at the root of the cache.
 * - The router state is updated at the root.
 */
export interface RefreshAction extends RouterAction {
  /**
   * Bypass invalidating the segment cache. Used by the Instant Navigation
   * Testing API to preserve prefetched data when refreshing after an MPA
   * navigation. Not exposed in production builds by default.
   */
  bypassCacheInvalidation?: boolean
}

export interface ServerActionAction extends RouterAction {
  actionId: string
  actionArgs: any[]
  resolve: (value: any) => void
  reject: (reason?: any) => void
}

/**
 * Navigate triggers a navigation to the provided url. It supports two types: `push` and `replace`.
 *
 * `navigateType`:
 * - `push` - pushes a new history entry in the browser history
 * - `replace` - replaces the current history entry in the browser history
 *
 * Navigate has multiple cache heuristics:
 * - page was prefetched
 *  - Apply router state tree from prefetch
 *  - Apply Flight data from prefetch to the cache
 *  - If Flight data is a string, it's a redirect and the state is updated to trigger a redirect
 *  - Check if hard navigation is needed
 *    - Hard navigation happens when a dynamic parameter below the common layout changed
 *    - When hard navigation is needed the cache is invalidated below the flightSegmentPath
 *    - The missing cache nodes of the page will be fetched in layout-router and trigger a server patch
 *  - If hard navigation is not needed
 *    - The cache is reused
 *    - If any cache nodes are missing they'll be fetched in layout-router and trigger a server patch
 * - page was not prefetched
 *  - The navigate was called from `next/router` (`router.push()` / `router.replace()`) / `next/link` without prefetched data available (e.g. the prefetch didn't come back from the server before clicking the link)
 *    - Flight data is fetched in the reducer (suspends the reducer)
 *    - Router state tree is created based on Flight data
 *    - Cache is filled based on the Flight data
 *
 * Above steps explain 3 cases:
 * - `soft` - Reuses the existing cache and fetches missing nodes in layout-router.
 * - `hard` - Creates a new cache where cache nodes are removed below the common layout and fetches missing nodes in layout-router.
 * - `optimistic` (explicit no prefetch) - Creates a new cache and kicks off the data fetch in the reducer. The data fetch is awaited in the layout-router.
 */
export interface NavigateAction extends RouterAction {
  url: URL
  isExternalUrl: boolean
  locationSearch: Location['search']
  navigateType: 'push' | 'replace'
  scrollBehavior: ScrollBehavior
  // Set when this is the commit phase of `router.experimental_prepare()`.
  preparation: PreparedNavigationRecord | null
}

/**
 * State shared by the prepare and commit phases of a navigation started with
 * `router.experimental_prepare()`. Both phases read and write it
 * synchronously.
 */
export type PreparedNavigationRecord = {
  // The time the prepare phase started. The commit only reuses BFCache entries
  // written at or after this time.
  preparedAt: number
  // The BFCache version when the prepare phase started. If a refresh or server
  // action invalidates the BFCache, the version changes, and the commit
  // doesn't reuse the prepared request.
  bfcacheVersion: number
  // For a route that wasn't known when the prepare phase started, the request
  // it's waiting on, and the tree it was made against. Null for a known route,
  // and once the response comes back. A commit that starts before then takes
  // over the request instead of issuing its own, and clears these fields.
  inFlightRequest: Promise<FetchServerResponseResult> | null
  inFlightRequestTree: FlightRouterState | null
  // For a route that wasn't known when the prepare phase started, the
  // processed response, once it comes back: the same arguments a regular
  // navigation passes to navigateToKnownRoute after fetching an unknown route.
  // A commit uses these instead of fetching the route again, because the route
  // cache entry the prepare phase wrote may already be expired (see
  // InliningHintsStale). Cleared by the commit.
  completedNavigation: {
    navigationSeed: NavigationSeed
    canonicalUrl: string
    debugInfo: Array<unknown> | null
    requestTree: FlightRouterState
  } | null
}

/**
 * Restore applies the provided router state.
 * - Used for `popstate` (back/forward navigation) where a known router state has to be applied.
 * - Also used when syncing the router state with `pushState`/`replaceState` calls.
 * - Router state is applied as-is from the history state, if available.
 * - If the history state does not contain the router state, the existing router state is used.
 * - If any cache node is missing it will be fetched in layout-router during rendering and the server-patch case.
 * - If existing cache nodes match these are used.
 */
export interface RestoreAction extends RouterAction {
  url: URL
  historyState: AppHistoryState | undefined
}

export type AppHistoryState = {
  tree: FlightRouterState
  renderedSearch: string
}

/**
 * Server-patch applies the provided Flight data to the cache and router tree.
 */
export interface ServerPatchAction extends RouterAction {
  previousTree: FlightRouterState
  url: URL
  nextUrl: string | null
  seed: NavigationSeed | null
  mpa: boolean
  navigateType: 'push' | 'replace'
  /**
   * Freshness policy for the retry navigation. `RefreshAll` re-fetches the
   * tree's dynamic data (genuine tree mismatch). `HistoryTraversal` reuses the
   * data already in the tree (when only the URL needs correcting after a
   * redirect).
   */
  freshnessPolicy: FreshnessPolicy.RefreshAll | FreshnessPolicy.HistoryTraversal
}

/**
 * PrefetchKind defines the type of prefetching that should be done.
 * - `auto` - if the page is dynamic, prefetch the page data partially, if static prefetch the page data fully.
 * - `full` - prefetch the page data fully.
 * - `shell` - the same as `auto`, named after the stage it prefetches.
 * - `prefetch` - the same as `full`, named after the stage it prefetches.
 * - `navigation` - prefetch up to where `navigation()` resolves. Without
 *   Partial Prefetching, this is the same as `full`.
 */

export enum PrefetchKind {
  AUTO = 'auto',
  FULL = 'full',
  SHELL = 'shell',
  PREFETCH = 'prefetch',
  NAVIGATION = 'navigation',
}

export interface PushRef {
  /**
   * If the app-router should push a new history entry in app-router's useEffect()
   */
  pendingPush: boolean
  /**
   * Multi-page navigation through location.href.
   */
  mpaNavigation: boolean
  /**
   * Skip applying the router state to the browser history state.
   */
  preserveCustomHistoryState: boolean
}

/**
 * Controls the scroll behavior for a navigation.
 */
export const enum ScrollBehavior {
  /** Use per-node ScrollRef to decide whether to scroll. */
  Default = 0,
  /** Suppress scroll entirely (e.g. scroll={false} on Link or router.push). */
  NoScroll = 1,
}

export type ScrollHandlerRef = {
  /**
   * The scroll ref from the active scroll-owning navigation (or null when
   * none is active). Carried forward across no-op navigations that create no
   * new scroll targets (such as refreshes or revalidating server actions) so
   * any pending route or hash scroll remains intact. On a subsequent
   * navigation that creates new scroll targets or changes the hash, the
   * previous scrollRef is invalidated (`current = false`, `hashFragment = null`).
   */
  scrollRef: ScrollRef | null
  /**
   * When true, the scroll handler uses the navigation-level `scrollRef`
   * for every segment regardless of per-node state. Used for hash-only
   * navigations where every segment should be treated as a scroll
   * target. When false, the handler checks `renderTree.data.scrollRef`
   * instead (per-node), so only segments that actually navigated scroll.
   */
  forceScroll: boolean
  /**
   * If only the URL's hash fragment changed.
   */
  onlyHashChange: boolean
}

/**
 * Handles keeping the state of app-router.
 */
export type AppRouterState = {
  /**
   * The router state, this is written into the history state in app-router using replaceState/pushState.
   * - Has to be serializable as it is written into the history state.
   * - Holds which segments and parallel routes are shown on the screen.
   */
  tree: FlightRouterState
  /**
   * The render tree and the document head (see RootRouteTree). The tree holds
   * React nodes for every segment that is shown on screen as well as
   * previously shown segments, and in-progress data requests. The head is a
   * one-node render tree keyed at the metadata vary path.
   *
   * One object per committed navigation; the prefetch scheduler compares it by
   * identity (see PrefetchTask.renderTreeAtTimeOfPrefetch).
   */
  root: RootRouteTree<CacheNode>
  /**
   * Decides if the update should create a new history entry and if the navigation has to trigger a browser navigation.
   */
  pushRef: PushRef
  /**
   * Decides if the update should apply scroll management.
   */
  scrollRef: ScrollHandlerRef
  /**
   * The canonical url that is pushed/replaced.
   * - This is the url you see in the browser.
   */
  canonicalUrl: string

  /**
   * The search query observed by the server during rendering. This may be
   * different from the canonical URL's search query if the server performed
   * a rewrite. Even though a client component won't observe this (unless it
   * were passed from a Server component), the client router needs to know this
   * so it can properly cache segment data; it'ss part of a page segment's
   * cache key.
   */
  renderedSearch: string

  /**
   * The underlying "url" representing the UI state, which is used for intercepting routes.
   */
  nextUrl: string | null

  /**
   * The previous next-url that was used previous to a dynamic navigation.
   */
  previousNextUrl: string | null

  debugInfo: Array<unknown> | null
}

export type ReadonlyReducerState = Readonly<AppRouterState>
export type ReducerState =
  | (Promise<AppRouterState> & { _debugInfo?: Array<unknown> })
  | AppRouterState
