import { PrefetchHint } from '../../../shared/lib/app-router-types'
import { NOT_FOUND_SEGMENT_KEY } from '../../../shared/lib/segment'
import type { RouteTree } from '../segment-cache/cache'

/**
 * Whether a navigation goes full-page (MPA-style) when it reaches a segment
 * whose route structure doesn't match the current one. Used by the navigation
 * (updateRenderTreeOnNavigation in render-tree.ts) and by the prefetch
 * scheduler, which prefetches nothing for a full-page navigation.
 */
export function doesChangedSegmentRequireFullPageNavigation<TCurrent, TNext>(
  currentTree: RouteTree<TCurrent>,
  nextTree: RouteTree<TNext>
): boolean {
  return (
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
    ((nextTree.prefetchHints & PrefetchHint.IsRootLayoutOrAbove) !== 0 &&
      isNavigatingToNewRootLayout(currentTree, nextTree)) ||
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
    nextTree.segment === NOT_FOUND_SEGMENT_KEY ||
    currentTree.segment === NOT_FOUND_SEGMENT_KEY
  )
}

export function isNavigatingToNewRootLayout<TCurrent, TNext>(
  currentTree: RouteTree<TCurrent>,
  nextTree: RouteTree<TNext>
): boolean {
  // Decides whether navigating from currentTree to nextTree crosses into a
  // different root layout, which requires a full-page (MPA-style) navigation.
  //
  // The "root layout" is the highest-level layout in the tree. The segments at
  // or above it form the "root layout prefix", which the server marks with the
  // IsRootLayoutOrAbove hint. Two routes share a root layout iff their root
  // layout prefixes are structurally identical — same segments (ignoring
  // dynamic param *values*) for the same depth. So we walk the prefix in
  // lockstep and report a change as soon as the prefixes diverge.
  const currentInPrefix =
    (currentTree.prefetchHints & PrefetchHint.IsRootLayoutOrAbove) !== 0
  const nextInPrefix =
    (nextTree.prefetchHints & PrefetchHint.IsRootLayoutOrAbove) !== 0

  // Both trees have descended past the root layout with everything above
  // matching — same root layout.
  if (!currentInPrefix && !nextInPrefix) {
    return false
  }

  // One tree's root layout prefix is deeper than the other's, so the root
  // layout boundary moved — it must have changed.
  // E.g. /[lang]/layout.js -> /[lang]/[region]/layout.js
  if (currentInPrefix !== nextInPrefix) {
    return true
  }

  // Both segments are still inside the root layout prefix. They must match.
  // Compare dynamic param name and type but ignore the value: different values
  // (e.g. /[name] for slug1 vs slug2) still resolve to the same /[name]/layout.
  // E.g. /same/(group1)/layout.js -> /same/(group2)/layout.js: (group1) changed
  // to (group2) inside the prefix, so the root layout changed.
  const currentTreeSegment = currentTree.segment
  const nextTreeSegment = nextTree.segment
  if (Array.isArray(currentTreeSegment) && Array.isArray(nextTreeSegment)) {
    if (
      currentTreeSegment[0] !== nextTreeSegment[0] ||
      currentTreeSegment[2] !== nextTreeSegment[2]
    ) {
      return true
    }
  } else if (currentTreeSegment !== nextTreeSegment) {
    return true
  }

  // Keep walking the prefix. (Above the root layout there is only a `children`
  // slot, but we traverse all slots defensively.)
  const slots = nextTree.slots
  const currentTreeChildren = currentTree.slots
  if (slots !== null) {
    for (const [slot, nextTreeChild] of slots) {
      const currentTreeChild = currentTreeChildren?.get(slot)
      if (
        currentTreeChild === undefined ||
        isNavigatingToNewRootLayout(currentTreeChild, nextTreeChild)
      ) {
        return true
      }
    }
  }
  return false
}
