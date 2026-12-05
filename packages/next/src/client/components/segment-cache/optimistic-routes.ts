/**
 * Optimistic Routing (Known Routes)
 *
 * This module enables the client to predict route structure for URLs that
 * haven't been prefetched yet, based on previously learned route patterns.
 * When successful, this allows skipping the route tree prefetch request
 * entirely.
 *
 * The core idea is that many URLs map to the same route structure. For example,
 * /blog/post-1 and /blog/post-2 both resolve to /blog/[slug]. Once we've
 * prefetched one, we can predict the structure of the other.
 *
 * However, we can't always make this prediction. Static siblings (like
 * /blog/featured alongside /blog/[slug]) have different route structures.
 * When we learn a dynamic route, we also learn its static siblings so we
 * know when NOT to apply the prediction.
 *
 * Main entry points:
 *
 * 1. discoverKnownRoute: Called after receiving a route tree from the server.
 *    Traverses the route tree, compares URL parts to segments, and populates
 *    the known route tree if they match. Routes are always inserted into the
 *    cache.
 *
 * 2. matchKnownRoute: Called when looking up a route with no cache entry.
 *    Matches the candidate URL against learned patterns. Returns a synthetic
 *    cache entry if successful, or null to fall back to server resolution.
 *
 * Rewrite detection happens during traversal: if a URL path part doesn't match
 * the corresponding route segment, we stop populating the known route tree
 * (since the mapping is incorrect) but still insert the route into the cache.
 *
 * The known route tree is append-only with no eviction. Route patterns are
 * derived from the filesystem, so they don't become stale within a session.
 * Cache invalidation on deploy clears everything anyway.
 *
 * Current limitations (deopt to server resolution):
 * - Rewrites: Detected during traversal (tree not populated, but route cached)
 * - Intercepted routes: The route tree varies by referrer (Next-Url header),
 *   so we can't predict the correct structure from the URL alone. Patterns are
 *   still stored during discovery (so the trie stays populated for non-
 *   intercepted siblings), but matching bails out when the pattern is marked
 *   as interceptable.
 */

import type { DynamicParamTypesShort } from '../../../shared/lib/app-router-types'
import { PrefetchHint } from '../../../shared/lib/app-router-types'
import {
  DEFAULT_SEGMENT_KEY,
  PAGE_SEGMENT_KEY,
} from '../../../shared/lib/segment'
import {
  type SegmentRequestKey,
  appendSegmentRequestKeyPart,
  createSegmentRequestKeyPart,
} from '../../../shared/lib/segment-cache/segment-value-encoding'
import type {
  RouteTree,
  RootRouteTree,
  RSCSegmentData,
  FulfilledRouteCacheEntry,
} from './cache'
import {
  EntryStatus,
  writeRouteIntoCache,
  fulfillRouteCacheEntry,
  getCurrentRouteCacheVersion,
  type PendingRouteCacheEntry,
  createMetadataRouteTree,
  createRootRouteTree,
  getHeadRequestKey,
} from './cache'
import { isValueExpired } from './cache-map'
import {
  canonicalizeURLPart,
  normalizeRenderedSearch,
  doesStaticSegmentAppearInURL,
} from '../../route-params'
import type { NormalizedPathname, NormalizedSearch } from './cache-key'
import { splitPathnameIntoParts } from './cache-key'
import {
  appendLayoutVaryPath,
  finalizeVaryPath,
  getShellSegmentVaryPath,
  type PartialVaryPath,
  type VaryPath,
} from './vary-path'

/**
 * The known route tree is analogous to a route table. A different routing
 * implementation might use regexes or URLPattern; ours uses a trie indexed
 * by URL path segments.
 *
 * Each node (KnownRoutePart) represents a position in the URL and can have:
 * - staticChildren: Map of literal segments to child nodes
 * - dynamicChild: A single dynamic segment node ([slug], [...params], etc.)
 * - pattern: A cache entry template for routes that terminate here
 *
 * This tree only contains segments that correspond to actual filesystem routes.
 * Route groups like (marketing) and parallel routes like @modal are not
 * included since they don't appear in URLs. Similarly, if a URL is rewritten
 * to a different filesystem path, the original URL segments don't appear here
 * — only the resolved filesystem route structure is stored.
 *
 * Example tree after learning /blog/[slug], /blog/featured, and /about:
 *
 *   ├── about
 *   └── blog
 *       ├── featured
 *       └── [slug]
 *
 * When matching /blog/hello:
 *   1. "blog" matches static child
 *   2. "hello" doesn't match "featured", falls through to [slug]
 *   3. Returns [slug]'s pattern with resolved param { slug: "hello" }
 */
type KnownRoutePartBase = {
  // Known static paths at this level. The null vs Map distinction is
  // semantically meaningful:
  // - null: Static siblings are UNKNOWN at this level (e.g., webpack dev mode
  //   where routes are compiled on-demand). If there's a dynamicChild, we
  //   can't safely match it because the URL might be an unknown static sibling.
  // - Map (even if empty): Static siblings are KNOWN. We can safely match a
  //   dynamicChild if the URL doesn't match any entry in the Map.
  staticChildren: Map<string, KnownRoutePart> | null

  // The cache entry that serves as a pattern for this route.
  // When a URL matches, we clone this and substitute param values.
  // null means we know this path exists (from static siblings) but haven't
  // learned its structure yet.
  pattern: FulfilledRouteCacheEntry | null

  // True when parallel route branches disagree about the dynamic segment at
  // this level — different param name or type, e.g. an @modal/[...catchAll]
  // slot alongside [username]. The trie can only model one dynamic child per
  // level, so prediction below this level would bind one branch's URL parts
  // to another branch's params. Once set, discovery stops storing patterns
  // beneath this level and matching bails out to server resolution.
  //
  // TODO: Consider including conflicting sibling dynamic params in the route
  // tree, like we do for static siblings, and attempting to match both.
  hasConflictingDynamicChildren: boolean

  // True once a prediction made from this node's pattern was contradicted by
  // the server: the URL has a rewrite or redirect that behaves dynamically
  // (e.g. /docs/changelog redirects to /changelog while /docs/alpha renders
  // [collection]/[...slug]). Since rewrite behavior can vary by param value,
  // no URL terminating at this node can be predicted safely, so matching
  // bails out to server resolution. Lives on the node rather than on the
  // pattern entry so it survives the pattern being evicted (by staleness or
  // cache invalidation) and re-learned from a later response.
  hasDynamicRewrite: boolean

  // True when discovery hit a rewrite-caused URL/route mismatch at this level,
  // e.g. a proxy mapping /alpha to /de/alpha. The rewritten route is never
  // stored as a pattern, but an unrewritten sibling of the same URL shape
  // (/en resolving to /[locale]) still is, so later URLs of that shape would
  // be predicted from it. Once set, matching skips this level's dynamic child
  // and those URLs resolve via /_tree.
  hasRewrittenURLPart: boolean

  // TODO: For prefix rewrite support. When true, this part may not appear in
  // the candidate URL because it was injected by a rewrite. Today, discovery
  // refuses to store a pattern for such routes (see the cache key comparison
  // in discoverKnownRoutePart); this field would let them be predicted.
  // mayBeSkippedInURL: boolean
}

// The dynamic child fields are structured as a union so that narrowing on
// dynamicChild also narrows dynamicChildParamName and dynamicChildParamType.
type KnownRoutePartWithoutDynamicChild = KnownRoutePartBase & {
  dynamicChild: null
  dynamicChildParamName: null
  dynamicChildParamType: null
}

type KnownRoutePartWithDynamicChild = KnownRoutePartBase & {
  dynamicChild: KnownRoutePart
  dynamicChildParamName: string
  dynamicChildParamType: DynamicParamTypesShort
}

export type KnownRoutePart =
  | KnownRoutePartWithoutDynamicChild
  | KnownRoutePartWithDynamicChild

/**
 * Read the pattern from a KnownRoutePart, evicting it if expired.
 *
 * This prevents stale patterns (e.g. from InliningHintsStale route entries
 * with staleAt = -1) from being cloned into synthetic entries indefinitely.
 * Once evicted, the pattern slot can be repopulated by the next
 * discoverKnownRoute call with a fresh entry from a /_tree response.
 */
function readPattern(
  now: number,
  part: KnownRoutePart
): FulfilledRouteCacheEntry | null {
  const pattern = part.pattern
  if (pattern === null) {
    return null
  }
  if (isValueExpired(now, getCurrentRouteCacheVersion(), pattern)) {
    // The pattern is expired. Null it out so the slot can be repopulated.
    part.pattern = null
    return null
  }
  return pattern
}

function createEmptyPart(): KnownRoutePart {
  return {
    staticChildren: null,
    dynamicChild: null,
    dynamicChildParamName: null,
    dynamicChildParamType: null,
    pattern: null,
    hasConflictingDynamicChildren: false,
    hasDynamicRewrite: false,
    hasRewrittenURLPart: false,
  }
}

// The root of the known route tree.
let knownRouteTreeRoot: KnownRoutePart = createEmptyPart()

/**
 * Learns a route pattern from a server response and inserts it into the cache.
 *
 * Called after receiving a route tree from the server (initial load, navigation,
 * or prefetch). Traverses the route tree, compares URL parts to segments, and
 * populates the known route tree if they match. Routes are always inserted into
 * the cache regardless of whether the URL matches the route structure.
 *
 * When pendingEntry is provided, it's fulfilled and used. When null, an entry
 * is created and inserted into the route cache map.
 *
 * When hasDynamicRewrite is true, the node the route terminates at is marked
 * as having a dynamic rewrite, which prevents URLs of its shape from being
 * predicted. This is set when we detect a mismatch between what we predicted
 * and what the server returned.
 *
 * Returns the fulfilled route cache entry.
 */
export function discoverKnownRoute(
  now: number,
  pathname: string,
  search: NormalizedSearch,
  nextUrl: string | null,
  pendingEntry: PendingRouteCacheEntry | null,
  root: RootRouteTree<RSCSegmentData | null>,
  couldBeIntercepted: boolean,
  canonicalUrl: string,
  renderedSearch: NormalizedSearch,
  supportsPerSegmentPrefetching: boolean,
  hasDynamicRewrite: boolean
): FulfilledRouteCacheEntry {
  // A route cache entry is shared by every hash of the route, and readers
  // append the target's hash to this URL, so it must not carry one.
  const hashIndex = canonicalUrl.indexOf('#')
  if (hashIndex !== -1) {
    canonicalUrl = canonicalUrl.slice(0, hashIndex)
  }

  const tree = root.tree

  const pathnameParts = splitPathnameIntoParts(pathname)

  if (pendingEntry !== null) {
    // Fulfill the pending entry first
    const fulfilledEntry = fulfillRouteCacheEntry(
      now,
      pendingEntry,
      root,
      couldBeIntercepted,
      canonicalUrl,
      renderedSearch,
      supportsPerSegmentPrefetching
    )
    // Populate the known route tree (handles rewrite detection internally).
    // The entry is already in the cache; this just stores it as a pattern
    // if the URL matches the route structure.
    discoverKnownRoutePart(
      knownRouteTreeRoot,
      tree,
      pathnameParts,
      0,
      fulfilledEntry,
      now,
      pathname,
      search,
      nextUrl,
      root,
      couldBeIntercepted,
      canonicalUrl,
      renderedSearch,
      supportsPerSegmentPrefetching,
      hasDynamicRewrite
    )
    return fulfilledEntry
  }

  // No pending entry - discoverKnownRoutePart will create one and insert it
  // into the cache, or return an existing pattern if one exists.
  return discoverKnownRoutePart(
    knownRouteTreeRoot,
    tree,
    pathnameParts,
    0,
    null,
    now,
    pathname,
    search,
    nextUrl,
    root,
    couldBeIntercepted,
    canonicalUrl,
    renderedSearch,
    supportsPerSegmentPrefetching,
    hasDynamicRewrite
  )
}

/**
 * Bail out of populating the known route tree when discovery detects that the
 * URL doesn't match the route structure (a rewrite). The route entry is still
 * inserted into the cache for direct lookup — we just don't store it as a
 * pattern, since the URL and the tree describe different shapes.
 */
function handleMismatchDueToRewrite(
  existingEntry: FulfilledRouteCacheEntry | null,
  now: number,
  pathname: string,
  search: NormalizedSearch,
  nextUrl: string | null,
  root: RootRouteTree<RSCSegmentData | null>,
  couldBeIntercepted: boolean,
  canonicalUrl: string,
  renderedSearch: NormalizedSearch,
  supportsPerSegmentPrefetching: boolean
): FulfilledRouteCacheEntry {
  if (existingEntry !== null) {
    return existingEntry
  }
  return writeRouteIntoCache(
    now,
    pathname as NormalizedPathname,
    search,
    nextUrl,
    root,
    couldBeIntercepted,
    canonicalUrl,
    renderedSearch,
    supportsPerSegmentPrefetching
  )
}

/**
 * Gets or creates the dynamic child node for a KnownRoutePart. A node can
 * have at most one dynamic child. Sibling filesystem routes can't declare two
 * different params at the same level, but parallel route branches can (e.g.
 * @modal/[...catchAll] alongside [username]) — the caller detects that case
 * and marks the level as conflicted instead of calling this.
 */
function discoverDynamicChild(
  part: KnownRoutePart,
  paramName: string,
  paramType: DynamicParamTypesShort
): KnownRoutePart {
  if (part.dynamicChild !== null) {
    return part.dynamicChild
  }
  const newChild = createEmptyPart()
  // Type assertion needed because we're converting from "without" to "with"
  // dynamic child variant.
  const mutablePart = part as unknown as KnownRoutePartWithDynamicChild
  mutablePart.dynamicChild = newChild
  mutablePart.dynamicChildParamName = paramName
  mutablePart.dynamicChildParamType = paramType
  return newChild
}

/**
 * Recursive workhorse for discoverKnownRoute.
 *
 * Walks the route tree and URL parts in parallel, building out the known
 * route tree as it goes. At each step:
 * 1. Determines if the current segment appears in the URL (dynamic/static)
 * 2. Validates URL matches route structure (detects rewrites)
 * 3. Creates/updates the corresponding KnownRoutePart node
 * 4. Records static siblings for future matching
 * 5. Recurses into child slots (parallel routes)
 *
 * If a URL/route mismatch is detected (rewrite), we stop building the known
 * route tree but still cache the route entry for direct lookup.
 */
function discoverKnownRoutePart(
  parentKnownRoutePart: KnownRoutePart,
  routeTree: RouteTree<RSCSegmentData | null>,
  pathnameParts: readonly string[],
  partIndex: number,
  existingEntry: FulfilledRouteCacheEntry | null,
  // These are passed through unchanged for entry creation at the leaf
  now: number,
  pathname: string,
  search: NormalizedSearch,
  nextUrl: string | null,
  root: RootRouteTree<RSCSegmentData | null>,
  couldBeIntercepted: boolean,
  canonicalUrl: string,
  renderedSearch: NormalizedSearch,
  supportsPerSegmentPrefetching: boolean,
  hasDynamicRewrite: boolean
): FulfilledRouteCacheEntry {
  const segment = routeTree.segment
  const urlPart =
    partIndex < pathnameParts.length ? pathnameParts[partIndex] : null

  let knownRoutePart: KnownRoutePart = parentKnownRoutePart
  let nextPartIndex = partIndex

  if (typeof segment === 'string') {
    if (doesStaticSegmentAppearInURL(segment)) {
      // A visible static segment must consume exactly one URL part that
      // equals the segment. If the URL is exhausted or the URL part doesn't
      // match, the URL doesn't fit the route shape — the response was
      // rewrite-affected. Bail out.
      if (urlPart === null || urlPart !== segment) {
        parentKnownRoutePart.hasRewrittenURLPart = true
        return handleMismatchDueToRewrite(
          existingEntry,
          now,
          pathname,
          search,
          nextUrl,
          root,
          couldBeIntercepted,
          canonicalUrl,
          renderedSearch,
          supportsPerSegmentPrefetching
        )
      }

      if (parentKnownRoutePart.staticChildren === null) {
        parentKnownRoutePart.staticChildren = new Map()
      }
      let existingChild = parentKnownRoutePart.staticChildren.get(urlPart)
      if (existingChild === undefined) {
        existingChild = createEmptyPart()
        parentKnownRoutePart.staticChildren.set(urlPart, existingChild)
      }
      knownRoutePart = existingChild

      // Advance to next URL part.
      nextPartIndex = partIndex + 1
    }
    // else: Transparent segment (route group, __PAGE__, etc.)
    // Stay at the same known route part, don't advance URL parts
  } else {
    // Dynamic segment tuple: [paramName, paramCacheKey, paramType, staticSiblings]
    const paramName: string = segment[0]
    const paramCacheKey: string = segment[1]
    const paramType: DynamicParamTypesShort = segment[2]
    const staticSiblings: readonly string[] | null = segment[3]

    if (paramType !== 'oc' && urlPart === null) {
      // Every dynamic segment except the optional catch-all (`[[...param]]`)
      // must consume at least one URL part at runtime. If discovery reached
      // this segment with no URL parts left to consume, the URL doesn't fit
      // the route shape — the response was rewrite-affected. Bail out.
      parentKnownRoutePart.hasRewrittenURLPart = true
      return handleMismatchDueToRewrite(
        existingEntry,
        now,
        pathname,
        search,
        nextUrl,
        root,
        couldBeIntercepted,
        canonicalUrl,
        renderedSearch,
        supportsPerSegmentPrefetching
      )
    }

    if (
      staticSiblings !== null &&
      urlPart !== null &&
      staticSiblings.includes(urlPart)
    ) {
      // The route tree says this is a dynamic sibling, but the canonical URL
      // is a known static sibling. This is a mismatch.
      parentKnownRoutePart.hasRewrittenURLPart = true
      return handleMismatchDueToRewrite(
        existingEntry,
        now,
        pathname,
        search,
        nextUrl,
        root,
        couldBeIntercepted,
        canonicalUrl,
        renderedSearch,
        supportsPerSegmentPrefetching
      )
    }

    // The param's cache key holds the value parsed from the *rendered*
    // pathname. If the URL part(s) this segment would consume don't equal
    // that value, the response was rewrite-affected in a way that shifts
    // which URL part maps to which segment (e.g. a proxy injected a leading
    // locale segment). A static segment catches this above by failing to
    // match its URL part; a dynamic segment consumes whatever part is in
    // front of it, so compare against the rendered value instead. Bail out.
    switch (paramType) {
      case 'd': {
        // Canonicalize the URL part to the same encoded form the server used
        // for the cache key.
        if (
          urlPart !== null &&
          canonicalizeURLPart(urlPart) !== paramCacheKey
        ) {
          parentKnownRoutePart.hasRewrittenURLPart = true
          return handleMismatchDueToRewrite(
            existingEntry,
            now,
            pathname,
            search,
            nextUrl,
            root,
            couldBeIntercepted,
            canonicalUrl,
            renderedSearch,
            supportsPerSegmentPrefetching
          )
        }
        break
      }
      case 'c':
      case 'oc': {
        // Catch-alls consume every remaining URL part; their cache keys are
        // the rendered parts joined with '/' (empty string for an empty
        // optional catch-all). Comparing the joined remainder also catches a
        // rewrite that appended segments the URL doesn't have.
        const joinedRemainingParts = pathnameParts
          .slice(partIndex)
          .map(canonicalizeURLPart)
          .join('/')
        if (joinedRemainingParts !== paramCacheKey) {
          parentKnownRoutePart.hasRewrittenURLPart = true
          return handleMismatchDueToRewrite(
            existingEntry,
            now,
            pathname,
            search,
            nextUrl,
            root,
            couldBeIntercepted,
            canonicalUrl,
            renderedSearch,
            supportsPerSegmentPrefetching
          )
        }
        break
      }
      case 'ci(..)(..)':
      case 'ci(.)':
      case 'ci(..)':
      case 'ci(...)':
      case 'di(..)(..)':
      case 'di(.)':
      case 'di(..)':
      case 'di(...)':
        // Interception params embed relative markers in their values, and
        // patterns containing them are never used for prediction anyway (see
        // matchKnownRoutePart), so skip the comparison.
        break
      default:
        paramType satisfies never
    }

    if (
      parentKnownRoutePart.hasConflictingDynamicChildren ||
      (parentKnownRoutePart.dynamicChild !== null &&
        (parentKnownRoutePart.dynamicChildParamName !== paramName ||
          parentKnownRoutePart.dynamicChildParamType !== paramType))
    ) {
      // A different parallel route branch already claimed the dynamic child
      // at this level with a different param. Mark the level as conflicted
      // so matching bails out, and don't store a pattern via this branch.
      parentKnownRoutePart.hasConflictingDynamicChildren = true
      return handleMismatchDueToRewrite(
        existingEntry,
        now,
        pathname,
        search,
        nextUrl,
        root,
        couldBeIntercepted,
        canonicalUrl,
        renderedSearch,
        supportsPerSegmentPrefetching
      )
    }

    // URL matches route structure. Build the known route tree.
    knownRoutePart = discoverDynamicChild(
      parentKnownRoutePart,
      paramName,
      paramType
    )

    // Record static siblings as placeholder parts.
    // IMPORTANT: We use the null vs Map distinction to track whether
    // siblings are known at this level:
    // - staticChildren: null = siblings unknown (can't safely match dynamic)
    // - staticChildren: Map = siblings known (even if empty)
    // This matters in dev mode where webpack may not know all siblings yet.
    if (staticSiblings !== null) {
      // Siblings are known - ensure we have a Map (even if empty)
      if (parentKnownRoutePart.staticChildren === null) {
        parentKnownRoutePart.staticChildren = new Map()
      }
      for (const sibling of staticSiblings) {
        if (!parentKnownRoutePart.staticChildren.has(sibling)) {
          parentKnownRoutePart.staticChildren.set(sibling, createEmptyPart())
        }
      }
    }

    // Advance to next URL part. Catch-all segments (`[...param]` and
    // `[[...param]]`) absorb every remaining URL part at runtime (see
    // `matchKnownRoutePart`, which slices the rest of `pathnameParts`).
    if (paramType === 'c' || paramType === 'oc') {
      nextPartIndex = pathnameParts.length
    } else {
      nextPartIndex = partIndex + 1
    }
  }

  // Recurse into child routes. A route tree can have multiple parallel routes
  // (e.g., @modal alongside children). Each parallel route is a separate
  // branch, but they all share the same URL - we just need to traverse all
  // branches to build out the known route tree.
  const slots = routeTree.slots
  let resultFromChildren: FulfilledRouteCacheEntry | null = null
  if (slots !== null) {
    for (const childRouteTree of slots.values()) {
      // Skip branches with refreshState set - these were reused from a
      // different route (e.g., a "default" parallel slot) and don't represent
      // the actual route structure for this URL.
      if (childRouteTree.refreshState !== null) {
        continue
      }
      const result = discoverKnownRoutePart(
        knownRoutePart,
        childRouteTree,
        pathnameParts,
        nextPartIndex,
        existingEntry,
        now,
        pathname,
        search,
        nextUrl,
        root,
        couldBeIntercepted,
        canonicalUrl,
        renderedSearch,
        supportsPerSegmentPrefetching,
        hasDynamicRewrite
      )
      // All parallel route branches share the same URL, so they should all
      // reach compatible leaf nodes. We capture any result.
      resultFromChildren = result
    }
    if (resultFromChildren !== null) {
      return resultFromChildren
    }
    // Defensive fallback: no children returned a result. This shouldn't happen
    // for valid route trees, but handle it gracefully.
    return handleMismatchDueToRewrite(
      existingEntry,
      now,
      pathname,
      search,
      nextUrl,
      root,
      couldBeIntercepted,
      canonicalUrl,
      renderedSearch,
      supportsPerSegmentPrefetching
    )
  }

  // Reached a page node (`__PAGE__` leaf). If there are still URL parts
  // left to consume, the route tree is shorter than the URL, which means
  // the URL doesn't match the route structure (likely a rewrite).
  if (nextPartIndex < pathnameParts.length) {
    knownRoutePart.hasRewrittenURLPart = true
    return handleMismatchDueToRewrite(
      existingEntry,
      now,
      pathname,
      search,
      nextUrl,
      root,
      couldBeIntercepted,
      canonicalUrl,
      renderedSearch,
      supportsPerSegmentPrefetching
    )
  }

  // Reached a page node: the URL terminates here.
  if (hasDynamicRewrite) {
    knownRoutePart.hasDynamicRewrite = true
  }

  // Create/get the route cache entry and store as a pattern. First, check if
  // there's already a pattern for this route.
  const existingPattern = readPattern(now, knownRoutePart)
  if (existingPattern !== null) {
    return existingPattern
  }

  // Get or create the entry
  let entry: FulfilledRouteCacheEntry
  if (existingEntry !== null) {
    // Already have a fulfilled entry, use it directly. It's already in the
    // route cache map.
    entry = existingEntry
  } else {
    // Create the entry and insert it into the route cache map.
    entry = writeRouteIntoCache(
      now,
      pathname as NormalizedPathname,
      search,
      nextUrl,
      root,
      couldBeIntercepted,
      canonicalUrl,
      renderedSearch,
      supportsPerSegmentPrefetching
    )
  }

  // Store as pattern
  knownRoutePart.pattern = entry
  return entry
}

/**
 * Attempts to match a URL against learned route patterns.
 *
 * Returns a synthetic FulfilledRouteCacheEntry if the URL matches a known
 * pattern, or null if no match is found (fall back to server resolution).
 */
export function matchKnownRoute(
  now: number,
  pathname: string,
  search: NormalizedSearch
): FulfilledRouteCacheEntry | null {
  const pathnameParts = splitPathnameIntoParts(pathname)
  const match = matchKnownRoutePart(now, knownRouteTreeRoot, pathnameParts, 0)

  if (match === null) {
    return null
  }

  const matchedPart = match.part
  const pattern = match.pattern

  // If the pattern could be intercepted, we can't safely use it for prediction.
  // Interception routes resolve to different route trees depending on the
  // referrer (the Next-Url header), which means the same URL can map to
  // different page components depending on where the navigation originated.
  // Since the known route tree only stores a single pattern per URL shape, we
  // can't distinguish between the intercepted and non-intercepted cases, so we
  // bail out to server resolution.
  //
  // TODO: We could store interception behavior in the known route tree itself
  // (e.g., which segments use interception markers and what they resolve to).
  // With enough information embedded in the trie, we could match interception
  // routes entirely on the client without a server round-trip.
  if (pattern.couldBeIntercepted) {
    return null
  }

  // Closed parameters affect whether the route exists, even when none of its
  // components read them. Resolve the target URL on the server instead of
  // combining a predicted tree with UI cached for an allowed parameter value.
  if (
    pattern.root.tree.prefetchHints &
    (PrefetchHint.IsClosedParam | PrefetchHint.SubtreeHasClosedParams)
  ) {
    return null
  }

  // "Reify" the pattern: clone the template tree with concrete param values.
  // This substitutes params parsed from the URL (e.g., slug: "hello") into
  // dynamic segments and recomputes vary paths for correct segment cache
  // keying.
  const renderedSearch = normalizeRenderedSearch(search)
  const acc: ReifyAccumulator = { metadataVaryPath: null }
  const reifiedTree = reifyRouteTree(
    pattern.root.tree,
    pathnameParts,
    0,
    renderedSearch,
    null, // Start with null partial vary path at the root
    acc
  )
  if (reifiedTree === null) {
    return null
  }

  // The metadata tree is a flat page node without the intermediate layout
  // structure. Clone it with the updated metadata vary path collected during
  // the main tree traversal.
  const metadataVaryPath = acc.metadataVaryPath
  if (metadataVaryPath === null) {
    // This shouldn't be reachable for a valid route tree.
    return null
  }
  const reifiedMetadata = createMetadataRouteTree(
    metadataVaryPath,
    reifiedTree.prefetchHints,
    null
  )

  // Create a synthetic (predicted) entry. It's not inserted into the route
  // cache; it lives only as long as the task or navigation that read it. It
  // records the node it was predicted from so that if the prediction turns
  // out to be wrong (the server renders a different tree due to a dynamic
  // rewrite), the node can be marked and the shape is never predicted again
  // (see KnownRoutePart.hasDynamicRewrite).
  const syntheticEntry: FulfilledRouteCacheEntry = {
    canonicalUrl: pathname + search,
    status: EntryStatus.Fulfilled,
    blockedTasks: null,
    root: createRootRouteTree(reifiedTree, reifiedMetadata),
    couldBeIntercepted: pattern.couldBeIntercepted,
    supportsPerSegmentPrefetching: pattern.supportsPerSegmentPrefetching,
    predictedFrom: matchedPart,
    renderedSearch,
    ref: null,
    size: pattern.size,
    staleAt: pattern.staleAt,
    version: pattern.version,
  }

  return syntheticEntry
}

/**
 * Result of a successful match: the matched tree node and its pattern.
 * We return both because the synthetic entry records the node it was
 * predicted from (for dynamic rewrite detection).
 */
type KnownRouteMatch = {
  part: KnownRoutePart
  pattern: FulfilledRouteCacheEntry
} | null

/**
 * Recursively matches a URL against the known route tree.
 *
 * Matching priority (most specific first):
 * 1. Static children - exact path segment match
 * 2. Dynamic child - [param], [...param], [[...param]]
 * 3. Direct pattern - when no more URL parts remain
 *
 * Only selects the pattern. Param values are read from the URL when the
 * pattern is reified (see reifyRouteTree).
 * Returns null if no match found (caller should fall back to server).
 */
function matchKnownRoutePart(
  now: number,
  part: KnownRoutePart,
  pathnameParts: string[],
  partIndex: number
): KnownRouteMatch {
  const urlPart =
    partIndex < pathnameParts.length ? pathnameParts[partIndex] : null

  // If staticChildren is null, we don't know what static routes exist at this
  // level. This happens in webpack dev mode where routes are compiled
  // on-demand. We can't safely match a dynamicChild because the URL part might
  // be a static sibling we haven't discovered yet. Example: We know
  // /blog/[slug] exists, but haven't compiled /blog/featured. A request for
  // /blog/featured would incorrectly match /blog/[slug].
  if (part.staticChildren === null) {
    // The only safe match is a direct pattern when no URL parts remain.
    if (urlPart === null && !part.hasDynamicRewrite) {
      const pattern = readPattern(now, part)
      if (pattern !== null) {
        return { part, pattern }
      }
    }
    return null
  }

  // Static children take priority over dynamic. This ensures /blog/featured
  // matches its own route rather than /blog/[slug].
  if (urlPart !== null) {
    const staticChild = part.staticChildren.get(urlPart)
    if (staticChild !== undefined) {
      // Check if this is an "unknown" placeholder part. These are created when
      // we learn about static siblings (from the route tree's staticSiblings
      // field) but haven't prefetched them yet. We know the path exists but
      // don't know its structure, so we can't predict it.
      if (
        staticChild.pattern === null &&
        staticChild.dynamicChild === null &&
        staticChild.staticChildren === null
      ) {
        // Bail out - server must resolve this route.
        return null
      }
      const match = matchKnownRoutePart(
        now,
        staticChild,
        pathnameParts,
        partIndex + 1
      )
      if (match !== null) {
        return match
      }
      // Static child is a real node (not a placeholder) but its subtree
      // didn't match the remaining URL parts. This means the route exists
      // in the static subtree but hasn't been fully discovered yet. Do not
      // fall through to try the dynamic child — the static match is
      // authoritative. Bail out to server resolution.
      return null
    }
  }

  // Try dynamic child. Skip it entirely if parallel route branches disagree
  // about the dynamic segment at this level — any pattern stored beneath it
  // was learned under a conflicting model. Same when a rewrite was detected at
  // this level, see hasRewrittenURLPart.
  if (
    part.dynamicChild !== null &&
    !part.hasConflictingDynamicChildren &&
    !part.hasRewrittenURLPart
  ) {
    const dynamicPart = part.dynamicChild
    const paramType = part.dynamicChildParamType
    // Catch-alls terminate at the dynamic child, so a dynamic rewrite marked
    // there rules out predicting any URL that would end in it.
    const dynamicPattern = dynamicPart.hasDynamicRewrite
      ? null
      : readPattern(now, dynamicPart)

    switch (paramType) {
      case 'c':
        // Required catch-all [...param]: consumes 1+ URL parts
        if (dynamicPattern !== null && urlPart !== null) {
          return { part: dynamicPart, pattern: dynamicPattern }
        }
        break
      case 'oc': {
        // Optional catch-all [[...param]]: consumes 0+ URL parts
        if (dynamicPattern !== null) {
          if (urlPart !== null) {
            return { part: dynamicPart, pattern: dynamicPattern }
          }
          // urlPart is null - can match with zero parts, but a direct pattern
          // (e.g., page.tsx alongside [[...param]]) takes precedence.
          const directPattern = part.hasDynamicRewrite
            ? null
            : readPattern(now, part)
          if (directPattern === null) {
            return { part: dynamicPart, pattern: dynamicPattern }
          }
        }
        break
      }
      case 'd':
        // Regular dynamic [param]: consumes exactly 1 URL part.
        // Unlike catch-all which terminates here, regular dynamic must
        // continue recursing to find the leaf pattern.
        if (urlPart !== null) {
          return matchKnownRoutePart(
            now,
            dynamicPart,
            pathnameParts,
            partIndex + 1
          )
        }
        break
      // Intercepted routes use relative path markers like (.), (..), (...)
      // Their behavior depends on navigation context (soft vs hard nav),
      // so we can't predict them client-side. Defer to server.
      case 'ci(..)(..)':
      case 'ci(.)':
      case 'ci(..)':
      case 'ci(...)':
      case 'di(..)(..)':
      case 'di(.)':
      case 'di(..)':
      case 'di(...)':
        return null
      default:
        paramType satisfies never
    }
  }

  // No children matched. If we've consumed all URL parts, check for a direct
  // pattern at this node (the route terminates here).
  if (urlPart === null && !part.hasDynamicRewrite) {
    const pattern = readPattern(now, part)
    if (pattern !== null) {
      return { part, pattern }
    }
  }

  return null
}

/**
 * Accumulator for collecting data during reifyRouteTree traversal.
 * metadataVaryPath is collected from the first page node encountered
 * (parallel routes may have multiple pages, but metadata uses the first).
 */
type ReifyAccumulator = {
  metadataVaryPath: VaryPath | null
}

/**
 * "Reify" means to make concrete - we take an abstract pattern (the template
 * route tree) and produce a concrete instance with actual param values.
 *
 * This function clones a RouteTree, substituting dynamic segment values parsed
 * from the target URL and computing new vary paths. The vary path encodes
 * param values so segment cache entries can be correctly keyed.
 *
 * Each parallel route branch maps the same URL onto its own segments, so each
 * branch reads its params from the URL parts independently, using the same
 * rules as discoverKnownRoutePart. For example, given the URL /en/f/shoes:
 *
 *   children:     [locale]=en / f / [slug]=shoes
 *   @nav:         [locale]=en / [...catchAll]=f/shoes
 *
 * Inactive parallel routes become default segments, which is what the server
 * sends for them. On navigation, the client reuses whatever is active in those
 * slots at that time (see reuseActiveSegmentInDefaultSlot).
 *
 * Returns null if a branch doesn't fit the URL, in which case the route must
 * be resolved by the server.
 */
function reifyRouteTree(
  pattern: RouteTree<null>,
  pathnameParts: readonly string[],
  partIndex: number,
  search: NormalizedSearch,
  parentPartialVaryPath: PartialVaryPath | null,
  acc: ReifyAccumulator
): RouteTree<null> | null {
  const originalSegment = pattern.segment

  // This segment's param (if any) is a root param iff the segment is at or
  // above the root layout, which the server marks directly.
  const isRootParam =
    (pattern.prefetchHints & PrefetchHint.IsRootLayoutOrAbove) !== 0

  const urlPart =
    partIndex < pathnameParts.length ? pathnameParts[partIndex] : null

  let newSegment = originalSegment
  let partialVaryPath: PartialVaryPath | null
  let nextPartIndex = partIndex

  if (typeof originalSegment === 'string') {
    if (doesStaticSegmentAppearInURL(originalSegment)) {
      if (urlPart !== originalSegment) {
        return null
      }
      nextPartIndex = partIndex + 1
    }
    // Static segment: inherit partial vary path from parent
    partialVaryPath = parentPartialVaryPath
  } else {
    // Dynamic segment: compute new cache key and append to partial vary path
    const paramName = originalSegment[0]
    const paramType = originalSegment[2]
    const staticSiblings = originalSegment[3]
    let newCacheKey: string
    switch (paramType) {
      case 'd':
        if (urlPart === null) {
          return null
        }
        newCacheKey = canonicalizeURLPart(urlPart)
        nextPartIndex = partIndex + 1
        break
      case 'c':
        if (urlPart === null) {
          return null
        }
        newCacheKey = pathnameParts
          .slice(partIndex)
          .map(canonicalizeURLPart)
          .join('/')
        nextPartIndex = pathnameParts.length
        break
      case 'oc':
        // An empty optional catch-all is the empty string.
        newCacheKey = pathnameParts
          .slice(partIndex)
          .map(canonicalizeURLPart)
          .join('/')
        nextPartIndex = pathnameParts.length
        break
      case 'ci(..)(..)':
      case 'ci(.)':
      case 'ci(..)':
      case 'ci(...)':
      case 'di(..)(..)':
      case 'di(.)':
      case 'di(..)':
      case 'di(...)':
        // Patterns that could be intercepted are never predicted (see
        // matchKnownRoute).
        return null
      default:
        paramType satisfies never
        return null
    }
    newSegment = [paramName, newCacheKey, paramType, staticSiblings]
    partialVaryPath = appendLayoutVaryPath(
      parentPartialVaryPath,
      newCacheKey,
      paramName,
      isRootParam
    )
  }

  // Recurse into children with the (possibly updated) partial vary path
  let newSlots: Map<string, RouteTree<null>> | null = null
  const patternSlots = pattern.slots
  if (patternSlots !== null) {
    newSlots = new Map()
    for (const [key, childPattern] of patternSlots) {
      // An inactive parallel route was reused from whatever route was active
      // when the pattern was learned.
      if (childPattern.refreshState !== null) {
        newSlots.set(
          key,
          createDefaultRouteTree(pattern.requestKey, key, partialVaryPath)
        )
        continue
      }
      const childTree = reifyRouteTree(
        childPattern,
        pathnameParts,
        nextPartIndex,
        search,
        partialVaryPath,
        acc
      )
      if (childTree === null) {
        return null
      }
      newSlots.set(key, childTree)
    }
  } else if (
    originalSegment === PAGE_SEGMENT_KEY &&
    nextPartIndex < pathnameParts.length
  ) {
    // A page must consume the whole URL.
    return null
  }

  let newVaryPath: VaryPath
  if (originalSegment === PAGE_SEGMENT_KEY) {
    // Page segment: finalize with search params
    newVaryPath = finalizeVaryPath(pattern.requestKey, search, partialVaryPath)
    // Collect metadata vary path (first page wins; see getHeadRequestKey)
    if (acc.metadataVaryPath === null) {
      acc.metadataVaryPath = finalizeVaryPath(
        getHeadRequestKey(pattern.requestKey),
        search,
        partialVaryPath
      )
    }
  } else {
    // Layout segment: finalize without search params
    newVaryPath = finalizeVaryPath(pattern.requestKey, null, partialVaryPath)
  }
  return {
    requestKey: pattern.requestKey,
    segment: newSegment,
    shellVaryPath: getShellSegmentVaryPath(newVaryPath),
    refreshState: pattern.refreshState,
    // Route cache patterns never carry seed data (see
    // stripDataFromRouteTree), so neither do trees reified from them.
    data: null,
    varyPath: newVaryPath,
    slots: newSlots,
    prefetchHints: pattern.prefetchHints,
  }
}

function createDefaultRouteTree(
  parentRequestKey: SegmentRequestKey,
  parallelRouteKey: string,
  parentPartialVaryPath: PartialVaryPath | null
): RouteTree<null> {
  const requestKey = appendSegmentRequestKeyPart(
    parentRequestKey,
    parallelRouteKey,
    createSegmentRequestKeyPart(DEFAULT_SEGMENT_KEY)
  )
  const varyPath = finalizeVaryPath(requestKey, null, parentPartialVaryPath)
  return {
    requestKey,
    segment: DEFAULT_SEGMENT_KEY,
    shellVaryPath: getShellSegmentVaryPath(varyPath),
    refreshState: null,
    data: null,
    varyPath,
    slots: null,
    // The server derives a default segment's hints from its config and build
    // output, which the client doesn't have. Navigations replace default
    // segments with the active segment, so these shouldn't be read.
    prefetchHints: 0,
  }
}

/**
 * Resets the known route tree. Called during development when routes may
 * change due to hot reloading.
 */
export function resetKnownRoutes(): void {
  knownRouteTreeRoot = createEmptyPart()
}
