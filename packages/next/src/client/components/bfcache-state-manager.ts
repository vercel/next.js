import type { RouteTree } from './segment-cache/cache'
import type {
  CacheNode,
  FlightRouterState,
} from '../../shared/lib/app-router-types'
import type { Params } from '../../server/request/params'
import type { NavigationPromises } from '../../shared/lib/hooks-client-context.shared-runtime'
import { useState } from 'react'

// When the flag is disabled, only track the currently active tree
const MAX_BF_CACHE_ENTRIES = process.env.__NEXT_CACHE_COMPONENTS ? 3 : 1

/**
 * The values that `useParams()`, `usePathname()` and `useSearchParams()` read
 * in the subtree of a bfcache entry, and the URL its layout router context
 * holds.
 *
 * The active entry gets the router's current values. An inactive entry keeps
 * the values it had when it was last active. Inactive trees then see the
 * navigation state of their own route, not the active one, and don't re-render
 * when the active route changes.
 *
 * An entry that becomes active again gets the router's current values, and the
 * components in its tree that read them re-render, with their state preserved.
 * The values can differ from the ones the entry was hidden with, because an
 * entry is identified by its own segment only, not by the search params or the
 * segments below it: after `/a`, `/b`, `/a?x=1`, the entry for `a` is shown
 * again with new search params.
 */
export type RouterNavigationState = {
  url: string
  params: Params | null
  pathname: string | null
  searchParams: URLSearchParams | null
  // Dev only. The Suspense DevTools promises the same hooks read in dev.
  navigationPromises: NavigationPromises | null
}

export type RouterBFCacheEntry = {
  tree: FlightRouterState
  renderTree: RouteTree<CacheNode>
  stateKey: string
  navigationState: RouterNavigationState | null
  // How many times this entry became active again after another entry was
  // active at this level. The parent of the entry's `<Activity>` computes it,
  // so it is up to date even when the entry was never rendered while hidden.
  activations: number
  // The entries form a linked list, sorted in order of most recently active.
  next: RouterBFCacheEntry | null
}

/**
 * Keeps track of the most recent N trees (FlightRouterStates) that were active
 * at a certain segment level. E.g. for a segment "/a/b/[param]", this hook
 * tracks the last N param values that the router rendered for N.
 *
 * The result of this hook precisely determines the number and order of
 * trees that are rendered in parallel at their segment level.
 *
 * The purpose of this cache is to we can preserve the React and DOM state of
 * some number of inactive trees, by rendering them in an <Activity> boundary.
 * That means it would not make sense for the the lifetime of the cache to be
 * any longer than the lifetime of the React tree; e.g. if the hook were
 * unmounted, then the React tree would be, too. So, we use React state to
 * manage it.
 *
 * Each entry retains its render tree, including its RSC data. This hook
 * determines which trees should have their React and DOM state preserved
 * by <Activity>.
 */
export function useRouterBFCache(
  activeTree: FlightRouterState,
  activeRenderTree: RouteTree<CacheNode>,
  activeStateKey: string,
  activeNavigationState: RouterNavigationState | null
): RouterBFCacheEntry {
  // The currently active entry. The entries form a linked list, sorted in
  // order of most recently active. This allows us to reuse parts of the list
  // without cloning, unless there's a reordering or removal.
  // TODO: Once we start tracking back/forward history at each route level,
  // we should use the history order instead. In other words, when traversing
  // to an existing entry as a result of a popstate event, we should maintain
  // the existing order instead of moving it to the front of the list. I think
  // an initial implementation of this could be to pass an incrementing id
  // to history.pushState/replaceState, then use that here for ordering.
  const [prevActiveEntry, setPrevActiveEntry] = useState<RouterBFCacheEntry>(
    () => {
      const initialEntry: RouterBFCacheEntry = {
        tree: activeTree,
        renderTree: activeRenderTree,
        stateKey: activeStateKey,
        navigationState: activeNavigationState,
        activations: 0,
        next: null,
      }
      return initialEntry
    }
  )

  if (
    prevActiveEntry.tree === activeTree &&
    isNavigationStateEqual(
      prevActiveEntry.navigationState,
      activeNavigationState
    )
  ) {
    // Fast path. The active tree and its navigation state haven't changed, so
    // we can reuse the existing state.
    return prevActiveEntry
  }

  // The route tree changed. Note that this doesn't mean that the tree changed
  // *at this level* — the change may be due to a child route. Either way, we
  // need to either add or update the router tree in the bfcache.
  //
  // The rest of the code looks more complicated than it actually is because we
  // can't mutate the state in place; we have to copy-on-write.

  // Create a new entry for the active cache key. This is the head of the new
  // linked list.
  const newActiveEntry: RouterBFCacheEntry = {
    tree: activeTree,
    renderTree: activeRenderTree,
    stateKey: activeStateKey,
    navigationState: activeNavigationState,
    // Updated below if the entry is already in the cache.
    activations: 0,
    next: null,
  }

  // We need to append the old list onto the new list. If the head of the new
  // list was already present in the cache, then we'll need to clone everything
  // that came before it. Then we can reuse the rest.
  let n = 1
  let oldEntry: RouterBFCacheEntry | null = prevActiveEntry
  let clonedEntry: RouterBFCacheEntry = newActiveEntry
  while (oldEntry !== null && n < MAX_BF_CACHE_ENTRIES) {
    if (oldEntry.stateKey === activeStateKey) {
      // Fast path. This entry in the old list that corresponds to the key that
      // is now active. We've already placed a clone of this entry at the front
      // of the new list. We can reuse the rest of the old list without cloning.
      // NOTE: We don't need to worry about eviction in this case because we
      // haven't increased the size of the cache, and we assume the max size
      // is constant across renders. If we were to change it to a dynamic limit,
      // then the implementation would need to account for that.
      clonedEntry.next = oldEntry.next
      newActiveEntry.activations =
        oldEntry === prevActiveEntry
          ? // The same entry is still active.
            oldEntry.activations
          : oldEntry.activations + 1
      break
    } else {
      // Clone the entry and append it to the list.
      n++
      const entry: RouterBFCacheEntry = {
        tree: oldEntry.tree,
        renderTree: oldEntry.renderTree,
        stateKey: oldEntry.stateKey,
        navigationState: oldEntry.navigationState,
        activations: oldEntry.activations,
        next: null,
      }
      clonedEntry.next = entry
      clonedEntry = entry
    }
    oldEntry = oldEntry.next
  }

  setPrevActiveEntry(newActiveEntry)
  return newActiveEntry
}

// Compares the values by identity. The router keeps them stable for as long as
// the URL and the route tree don't change.
function isNavigationStateEqual(
  a: RouterNavigationState | null,
  b: RouterNavigationState | null
): boolean {
  if (a === b) {
    return true
  }
  if (a === null || b === null) {
    return false
  }
  return (
    a.url === b.url &&
    a.params === b.params &&
    a.pathname === b.pathname &&
    a.searchParams === b.searchParams &&
    a.navigationPromises === b.navigationPromises
  )
}
