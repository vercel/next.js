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

type KnownRoutePartBase = {
  staticChildren: Map<string, KnownRoutePart> | null
  pattern: FulfilledRouteCacheEntry | null
  hasConflictingDynamicChildren: boolean
  hasDynamicRewrite: boolean
}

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

function readPattern(
  now: number,
  part: KnownRoutePart
): FulfilledRouteCacheEntry | null {
  const pattern = part.pattern
  if (pattern === null) return null
  if (isValueExpired(now, getCurrentRouteCacheVersion(), pattern)) {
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
  }
}

function joinRemainingParts(
  pathnameParts: readonly string[],
  partIndex: number
): string {
  return pathnameParts.slice(partIndex).map(canonicalizeURLPart).join('/')
}

let knownRouteTreeRoot: KnownRoutePart = createEmptyPart()

export function discoverKnownRoute(
  now: number,
  pathname: string,
  search: NormalizedSearch,
  nextUrl: string | null,
  pendingEntry: PendingRouteCacheEntry | null,
  root: RootRouteTree<unknown>,
  couldBeIntercepted: boolean,
  canonicalUrl: string,
  renderedSearch: NormalizedSearch,
  supportsPerSegmentPrefetching: boolean,
  hasDynamicRewrite: boolean
): FulfilledRouteCacheEntry {
  const hashIndex = canonicalUrl.indexOf('#')
  if (hashIndex !== -1) {
    canonicalUrl = canonicalUrl.slice(0, hashIndex)
  }

  const pathnameParts = splitPathnameIntoParts(pathname)
  const existingEntry =
    pendingEntry !== null
      ? fulfillRouteCacheEntry(
          now,
          pendingEntry,
          root,
          couldBeIntercepted,
          canonicalUrl,
          renderedSearch,
          supportsPerSegmentPrefetching
        )
      : null

  const getOrWriteEntry = () =>
    existingEntry ??
    writeRouteIntoCache(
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

  function discoverPart(
    parentPart: KnownRoutePart,
    routeTree: RouteTree<unknown>,
    partIndex: number
  ): FulfilledRouteCacheEntry | null {
    const segment = routeTree.segment
    const urlPart =
      partIndex < pathnameParts.length ? pathnameParts[partIndex] : null
    let knownRoutePart = parentPart
    let nextPartIndex = partIndex

    if (typeof segment === 'string') {
      if (doesStaticSegmentAppearInURL(segment)) {
        if (urlPart !== segment) return null
        const staticChildren = (parentPart.staticChildren ??= new Map())
        let existingChild = staticChildren.get(urlPart)
        if (existingChild === undefined) {
          existingChild = createEmptyPart()
          staticChildren.set(urlPart, existingChild)
        }
        knownRoutePart = existingChild
        nextPartIndex = partIndex + 1
      }
    } else {
      const [paramName, paramCacheKey, paramType, staticSiblings] = segment
      if (
        (paramType !== 'oc' && urlPart === null) ||
        (staticSiblings !== null &&
          urlPart !== null &&
          staticSiblings.includes(urlPart))
      ) {
        return null
      }

      if (paramType === 'd') {
        if (
          urlPart !== null &&
          canonicalizeURLPart(urlPart) !== paramCacheKey
        ) {
          return null
        }
      } else if (paramType === 'c' || paramType === 'oc') {
        if (joinRemainingParts(pathnameParts, partIndex) !== paramCacheKey) {
          return null
        }
      }

      if (
        parentPart.hasConflictingDynamicChildren ||
        (parentPart.dynamicChild !== null &&
          (parentPart.dynamicChildParamName !== paramName ||
            parentPart.dynamicChildParamType !== paramType))
      ) {
        parentPart.hasConflictingDynamicChildren = true
        return null
      }

      if (parentPart.dynamicChild !== null) {
        knownRoutePart = parentPart.dynamicChild
      } else {
        const newChild = createEmptyPart()
        const mutable = parentPart as unknown as KnownRoutePartWithDynamicChild
        mutable.dynamicChild = newChild
        mutable.dynamicChildParamName = paramName
        mutable.dynamicChildParamType = paramType
        knownRoutePart = newChild
      }

      if (staticSiblings !== null) {
        const staticChildren = (parentPart.staticChildren ??= new Map())
        for (const sibling of staticSiblings) {
          if (!staticChildren.has(sibling)) {
            staticChildren.set(sibling, createEmptyPart())
          }
        }
      }

      nextPartIndex =
        paramType === 'c' || paramType === 'oc'
          ? pathnameParts.length
          : partIndex + 1
    }

    const slots = routeTree.slots
    if (slots !== null) {
      let result: FulfilledRouteCacheEntry | null = null
      for (const childRouteTree of slots.values()) {
        if (childRouteTree.refreshState !== null) continue
        result = discoverPart(knownRoutePart, childRouteTree, nextPartIndex)
      }
      return result
    }

    if (nextPartIndex < pathnameParts.length) return null
    if (hasDynamicRewrite) knownRoutePart.hasDynamicRewrite = true

    return (
      readPattern(now, knownRoutePart) ??
      (knownRoutePart.pattern = getOrWriteEntry())
    )
  }

  const discovered = discoverPart(knownRouteTreeRoot, root.tree, 0)
  return existingEntry ?? discovered ?? getOrWriteEntry()
}

export function matchKnownRoute(
  now: number,
  pathname: string,
  search: NormalizedSearch
): FulfilledRouteCacheEntry | null {
  const pathnameParts = splitPathnameIntoParts(pathname)
  const match = matchKnownRoutePart(now, knownRouteTreeRoot, pathnameParts, 0)
  if (match === null) return null

  const [matchedPart, pattern] = match
  if (
    pattern.couldBeIntercepted ||
    pattern.root.tree.prefetchHints &
      (PrefetchHint.IsClosedParam | PrefetchHint.SubtreeHasClosedParams)
  ) {
    return null
  }

  const renderedSearch = normalizeRenderedSearch(search)
  const acc: ReifyAccumulator = { metadataVaryPath: null }
  const reifiedTree = reifyRouteTree(
    pattern.root.tree,
    pathnameParts,
    0,
    renderedSearch,
    null,
    acc
  )
  if (reifiedTree === null || acc.metadataVaryPath === null) return null

  return {
    canonicalUrl: pathname + search,
    status: EntryStatus.Fulfilled,
    blockedTasks: null,
    root: createRootRouteTree(
      reifiedTree,
      createMetadataRouteTree(
        acc.metadataVaryPath,
        reifiedTree.prefetchHints,
        null
      )
    ),
    couldBeIntercepted: pattern.couldBeIntercepted,
    supportsPerSegmentPrefetching: pattern.supportsPerSegmentPrefetching,
    predictedFrom: matchedPart,
    renderedSearch,
    ref: null,
    size: pattern.size,
    staleAt: pattern.staleAt,
    version: pattern.version,
  }
}

type KnownRouteMatch = [KnownRoutePart, FulfilledRouteCacheEntry] | null

function readNonDynamicPattern(
  now: number,
  part: KnownRoutePart
): FulfilledRouteCacheEntry | null {
  return part.hasDynamicRewrite ? null : readPattern(now, part)
}

function matchKnownRoutePart(
  now: number,
  part: KnownRoutePart,
  pathnameParts: string[],
  partIndex: number
): KnownRouteMatch {
  const urlPart =
    partIndex < pathnameParts.length ? pathnameParts[partIndex] : null

  if (part.staticChildren !== null) {
    if (urlPart !== null) {
      const staticChild = part.staticChildren.get(urlPart)
      if (staticChild !== undefined) {
        if (
          staticChild.pattern === null &&
          staticChild.dynamicChild === null &&
          staticChild.staticChildren === null
        ) {
          return null
        }
        return matchKnownRoutePart(
          now,
          staticChild,
          pathnameParts,
          partIndex + 1
        )
      }
    }

    if (part.dynamicChild !== null && !part.hasConflictingDynamicChildren) {
      const dynamicPart = part.dynamicChild
      const paramType = part.dynamicChildParamType
      if (paramType === 'd') {
        if (urlPart !== null) {
          return matchKnownRoutePart(
            now,
            dynamicPart,
            pathnameParts,
            partIndex + 1
          )
        }
      } else if (paramType === 'c' || paramType === 'oc') {
        const dynamicPattern = readNonDynamicPattern(now, dynamicPart)
        if (
          dynamicPattern !== null &&
          (urlPart !== null ||
            (paramType === 'oc' && readNonDynamicPattern(now, part) === null))
        ) {
          return [dynamicPart, dynamicPattern]
        }
      } else {
        return null
      }
    }
  }

  if (urlPart === null) {
    const pattern = readNonDynamicPattern(now, part)
    if (pattern !== null) return [part, pattern]
  }
  return null
}

type ReifyAccumulator = {
  metadataVaryPath: VaryPath | null
}

function reifyRouteTree(
  pattern: RouteTree<null>,
  pathnameParts: readonly string[],
  partIndex: number,
  search: NormalizedSearch,
  parentPartialVaryPath: PartialVaryPath | null,
  acc: ReifyAccumulator
): RouteTree<null> | null {
  const originalSegment = pattern.segment
  const isRootParam =
    (pattern.prefetchHints & PrefetchHint.IsRootLayoutOrAbove) !== 0
  const urlPart =
    partIndex < pathnameParts.length ? pathnameParts[partIndex] : null
  let newSegment = originalSegment
  let partialVaryPath = parentPartialVaryPath
  let nextPartIndex = partIndex

  if (typeof originalSegment === 'string') {
    if (doesStaticSegmentAppearInURL(originalSegment)) {
      if (urlPart !== originalSegment) return null
      nextPartIndex = partIndex + 1
    }
  } else {
    const [paramName, , paramType, staticSiblings] = originalSegment
    let newCacheKey: string
    if (paramType === 'd') {
      if (urlPart === null) return null
      newCacheKey = canonicalizeURLPart(urlPart)
      nextPartIndex = partIndex + 1
    } else if (paramType === 'c' || paramType === 'oc') {
      if (paramType === 'c' && urlPart === null) return null
      newCacheKey = joinRemainingParts(pathnameParts, partIndex)
      nextPartIndex = pathnameParts.length
    } else {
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

  let newSlots: Map<string, RouteTree<null>> | null = null
  const patternSlots = pattern.slots
  if (patternSlots !== null) {
    newSlots = new Map()
    for (const [key, childPattern] of patternSlots) {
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
      if (childTree === null) return null
      newSlots.set(key, childTree)
    }
  } else if (
    originalSegment === PAGE_SEGMENT_KEY &&
    nextPartIndex < pathnameParts.length
  ) {
    return null
  }

  const isPage = originalSegment === PAGE_SEGMENT_KEY
  const newVaryPath = finalizeVaryPath(
    pattern.requestKey,
    isPage ? search : null,
    partialVaryPath
  )
  if (isPage && acc.metadataVaryPath === null) {
    acc.metadataVaryPath = finalizeVaryPath(
      getHeadRequestKey(pattern.requestKey),
      search,
      partialVaryPath
    )
  }

  return {
    requestKey: pattern.requestKey,
    segment: newSegment,
    shellVaryPath: getShellSegmentVaryPath(newVaryPath),
    refreshState: pattern.refreshState,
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
    prefetchHints: 0,
  }
}

export function resetKnownRoutes(): void {
  knownRouteTreeRoot = createEmptyPart()
}
