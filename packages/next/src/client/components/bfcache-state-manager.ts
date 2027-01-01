import type { RouteTree } from './segment-cache/cache'
import type {
  CacheNode,
  FlightRouterState,
} from '../../shared/lib/app-router-types'
import { useState } from 'react'

// When the flag is disabled, only track the currently active tree
const MAX_BF_CACHE_ENTRIES = process.env.__NEXT_CACHE_COMPONENTS ? 3 : 1

export type RouterBFCacheEntry = {
  tree: FlightRouterState
  renderTree: RouteTree<CacheNode>
  stateKey: string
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
function createBFCacheEntry(
  tree: FlightRouterState,
  renderTree: RouteTree<CacheNode>,
  stateKey: string
): RouterBFCacheEntry {
  return { tree, renderTree, stateKey, next: null }
}

export function useRouterBFCache(
  activeTree: FlightRouterState,
  activeRenderTree: RouteTree<CacheNode>,
  activeStateKey: string
): RouterBFCacheEntry {
  const [prevActiveEntry, setPrevActiveEntry] = useState<RouterBFCacheEntry>(
    () => createBFCacheEntry(activeTree, activeRenderTree, activeStateKey)
  )

  if (prevActiveEntry.tree === activeTree) {
    return prevActiveEntry
  }

  const newActiveEntry = createBFCacheEntry(
    activeTree,
    activeRenderTree,
    activeStateKey
  )

  let n = 1
  let oldEntry: RouterBFCacheEntry | null = prevActiveEntry
  let clonedEntry = newActiveEntry
  while (oldEntry !== null && n < MAX_BF_CACHE_ENTRIES) {
    if (oldEntry.stateKey === activeStateKey) {
      clonedEntry.next = oldEntry.next
      break
    }
    n++
    clonedEntry = clonedEntry.next = createBFCacheEntry(
      oldEntry.tree,
      oldEntry.renderTree,
      oldEntry.stateKey
    )
    oldEntry = oldEntry.next
  }

  setPrevActiveEntry(newActiveEntry)
  return newActiveEntry
}
