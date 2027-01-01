import type {
  FlightRouterState,
  Segment as FlightRouterStateSegment,
} from '../../../shared/lib/app-router-types'
import {
  PrefetchHint,
  SubtreePrefetchHints,
  propagateSubtreeBits,
} from '../../../shared/lib/app-router-types'
import type {
  PartialTransportData,
  PartialTransportNode,
  TransportSegment,
  TransportSegmentData,
} from '../../../shared/lib/rsc-transport'
import { readFulfilledValue } from '../../../shared/lib/rsc-transport'
import type { VaryParamsIterable } from '../../../shared/lib/segment-cache/vary-params-decoding'
import { decodeVaryParams } from '../../../shared/lib/segment-cache/vary-params-decoding'
import {
  type SegmentRequestKey,
  ROOT_SEGMENT_REQUEST_KEY,
  appendSegmentRequestKeyPart,
  createSegmentRequestKeyPart,
} from '../../../shared/lib/segment-cache/segment-value-encoding'
import { DEFAULT_SEGMENT_KEY } from '../../../shared/lib/segment'
import {
  doesStaticSegmentAppearInURL,
  getCacheKeyForDynamicParam,
  parseDynamicParamFromURLPart,
} from '../../route-params'
import type { NormalizedSearch } from './cache-key'
import { splitPathnameIntoParts } from './cache-key'
import type { PartialVaryPath, VaryPath } from './vary-path'
import { getPartialVaryPath } from './vary-path'
import {
  type RouteTree,
  type RootRouteTree,
  type RSCSegmentData,
  type RefreshState,
  type RouteTreeAccumulator,
  convertFlightRouterStateToRouteTree,
  convertRootFlightRouterStateToRouteTree,
  createMetadataRouteTree,
  createRootRouteTree,
  createRouteTreeNode,
} from './route-tree'
export { createRouteTreeNode }
import { computeDynamicStaleAt } from './bfcache'

function throwInvariant(message: string): never {
  if (process.env.NODE_ENV !== 'production') {
    const { InvariantError } =
      require('../../../shared/lib/invariant-error') as typeof import('../../../shared/lib/invariant-error')
    throw new InvariantError(message)
  }
  throw new Error('')
}

function decodeSegmentData(
  data: TransportSegmentData,
  rootVaryParams: VaryParamsIterable | null,
  isResponsePartial: boolean,
  respectBooleanWhenNotCacheComponents: boolean
): RSCSegmentData {
  return {
    rsc: data.r,
    isPartial:
      typeof data.p === 'boolean'
        ? respectBooleanWhenNotCacheComponents &&
          !process.env.__NEXT_CACHE_COMPONENTS
          ? data.p
          : isResponsePartial
        : readFulfilledIsPartial(data.p),
    varyParams: decodeVaryParams(data.v, rootVaryParams),
    staleTimeSeconds:
      data.s !== undefined ? readFulfilledStaleTimeSeconds(data.s) : null,
  }
}

export type NavigationSeed = {
  renderedSearch: NormalizedSearch
  root: RootRouteTree<RSCSegmentData | null>
  dynamicStaleAt: number
  treeDivergedFromBase: boolean
}

export function createNavigationSeed(
  now: number,
  currentTree: FlightRouterState | null,
  transportData: PartialTransportData | null,
  rootVaryParams: VaryParamsIterable | null,
  isResponsePartial: boolean,
  renderedPathname: string | null,
  renderedSearch: string,
  metadataVaryPath: VaryPath | null,
  dynamicStaleTimeSeconds: number
): NavigationSeed {
  const normalizedRenderedSearch = renderedSearch as NormalizedSearch
  const acc: RouteTreeAccumulator = {
    metadataVaryPath: null,
    treeDivergedFromBase: false,
  }
  let routeTree: RouteTree<RSCSegmentData | null>
  let headData: RSCSegmentData | null = null
  if (transportData !== null) {
    routeTree = decodeTransportTreeIntoRouteTree(
      transportData.t,
      currentTree,
      rootVaryParams,
      isResponsePartial,
      renderedPathname,
      normalizedRenderedSearch,
      acc
    )
    if (transportData.h !== undefined) {
      headData = decodeSegmentData(
        transportData.h,
        rootVaryParams,
        isResponsePartial,
        true
      )
    }
  } else {
    if (currentTree === null) {
      throwInvariant(
        'Cannot convert a server response with no transport data and no base tree.'
      )
    }
    routeTree = convertRootFlightRouterStateToRouteTree(
      currentTree,
      normalizedRenderedSearch,
      acc
    )
  }

  metadataVaryPath ??= acc.metadataVaryPath
  if (metadataVaryPath === null) {
    throwInvariant(
      'Cannot key the head of a server response: its tree has no page segment.'
    )
  }

  return {
    root: createRootRouteTree(
      routeTree,
      createMetadataRouteTree(
        metadataVaryPath,
        routeTree.prefetchHints,
        headData
      )
    ),
    renderedSearch: normalizedRenderedSearch,
    dynamicStaleAt: computeDynamicStaleAt(now, dynamicStaleTimeSeconds),
    treeDivergedFromBase: acc.treeDivergedFromBase,
  }
}

function resolveTransportSegment(
  transportSegment: TransportSegment,
  pathnameParts: Array<string> | null,
  pathnamePartsIndex: number
): FlightRouterStateSegment {
  if (typeof transportSegment === 'string') return transportSegment
  let paramKey = transportSegment.k
  if (paramKey === null) {
    if (pathnameParts === null) {
      throwInvariant(
        'Cannot resolve a dynamic segment that has no param value: the response provides no rendered pathname to parse it from.'
      )
    }
    paramKey = getCacheKeyForDynamicParam(
      parseDynamicParamFromURLPart(
        transportSegment.t,
        pathnameParts,
        pathnamePartsIndex
      )
    )
  }
  return [transportSegment.n, paramKey, transportSegment.t, transportSegment.s]
}

function doSegmentsMatch(
  a: FlightRouterStateSegment,
  b: FlightRouterStateSegment
): boolean {
  return typeof a === 'string' || typeof b === 'string'
    ? a === b
    : a[0] === b[0] && a[2] === b[2] && a[1] === b[1]
}

export function decodeTransportTreeIntoRouteTree(
  transportNode: PartialTransportNode,
  baseRouterState: FlightRouterState | null,
  rootVaryParams: VaryParamsIterable | null,
  isResponsePartial: boolean,
  renderedPathname: string | null,
  renderedSearch: NormalizedSearch,
  acc: RouteTreeAccumulator
): RouteTree<RSCSegmentData | null> {
  const pathnameParts =
    renderedPathname !== null ? splitPathnameIntoParts(renderedPathname) : null

  function decodeNode(
    node: PartialTransportNode,
    originalSegment: FlightRouterStateSegment,
    base: FlightRouterState | undefined,
    compareBase: FlightRouterState | undefined,
    requestKey: SegmentRequestKey,
    parentPartialVaryPath: PartialVaryPath | null,
    parentRenderedSearch: NormalizedSearch,
    pathnamePartsIndex: number
  ): RouteTree<RSCSegmentData | null> {
    const nodeData = node.d
    const inheritsFromBase = nodeData !== undefined && nodeData.r === null
    const inheritedBase = inheritsFromBase ? base : undefined

    if (
      compareBase !== undefined &&
      !acc.treeDivergedFromBase &&
      (typeof node.s === 'string' || node.s.k != null) &&
      originalSegment !== DEFAULT_SEGMENT_KEY &&
      !doSegmentsMatch(compareBase[0], originalSegment)
    ) {
      acc.treeDivergedFromBase = true
    }

    let prefetchHints = node.h ?? inheritedBase?.[4] ?? 0
    const baseRefresh = inheritedBase?.[2] ?? null
    const refreshState: RefreshState | null =
      baseRefresh !== null
        ? {
            canonicalUrl: baseRefresh[0] as string,
            renderedSearch: parentRenderedSearch,
          }
        : null

    const tree = createRouteTreeNode<RSCSegmentData>(
      originalSegment,
      (prefetchHints & PrefetchHint.IsRootLayoutOrAbove) !== 0,
      requestKey,
      parentPartialVaryPath,
      parentRenderedSearch,
      refreshState,
      acc
    )
    const partialVaryPath = getPartialVaryPath(tree.varyPath)

    let slots: Map<string, RouteTree<RSCSegmentData | null>> | null = null
    const transportChildren = node.c
    const baseChildren = inheritedBase?.[1]
    if (transportChildren !== undefined) {
      slots = new Map()
      for (const [parallelRouteKey, childNode] of transportChildren) {
        const childSegment = resolveTransportSegment(
          childNode.s,
          pathnameParts,
          pathnamePartsIndex
        )

        let childCompareBase: FlightRouterState | undefined
        if (compareBase !== undefined && !acc.treeDivergedFromBase) {
          const candidate = compareBase[1][parallelRouteKey]
          if (candidate === undefined) {
            if (childSegment !== DEFAULT_SEGMENT_KEY) {
              acc.treeDivergedFromBase = true
            }
          } else if ((candidate[2] ?? null) === null) {
            childCompareBase = candidate
          }
        }

        const nextPartsIndex =
          typeof childSegment !== 'string' ||
          doesStaticSegmentAppearInURL(childSegment)
            ? pathnamePartsIndex + 1
            : pathnamePartsIndex

        slots.set(
          parallelRouteKey,
          decodeNode(
            childNode,
            childSegment,
            baseChildren?.[parallelRouteKey],
            childCompareBase,
            appendSegmentRequestKeyPart(
              requestKey,
              parallelRouteKey,
              createSegmentRequestKeyPart(childSegment)
            ),
            partialVaryPath,
            parentRenderedSearch,
            nextPartsIndex
          )
        )
      }
    }
    if (baseChildren !== undefined) {
      for (const parallelRouteKey in baseChildren) {
        if (transportChildren?.has(parallelRouteKey)) continue
        const childBase = baseChildren[parallelRouteKey]
        slots ??= new Map()
        slots.set(
          parallelRouteKey,
          convertFlightRouterStateToRouteTree(
            childBase,
            appendSegmentRequestKeyPart(
              requestKey,
              parallelRouteKey,
              createSegmentRequestKeyPart(childBase[0])
            ),
            partialVaryPath,
            parentRenderedSearch,
            acc
          )
        )
      }
    }

    if (inheritsFromBase) {
      let propagated = prefetchHints & ~SubtreePrefetchHints
      if (slots !== null) {
        for (const childTree of slots.values()) {
          propagated = propagateSubtreeBits(propagated, childTree.prefetchHints)
        }
      }
      prefetchHints = propagated
    }

    if (nodeData !== undefined) {
      tree.data = decodeSegmentData(
        nodeData,
        rootVaryParams,
        isResponsePartial,
        false
      )
    }

    tree.slots = slots
    tree.prefetchHints = prefetchHints
    return tree
  }

  const base = baseRouterState ?? undefined
  return decodeNode(
    transportNode,
    resolveTransportSegment(transportNode.s, pathnameParts, 0),
    base,
    base,
    ROOT_SEGMENT_REQUEST_KEY,
    null,
    renderedSearch,
    0
  )
}

const notFulfilled = Symbol()

export function readFulfilledIsPartial(isPartial: Promise<void>): boolean {
  return readFulfilledValue(isPartial, notFulfilled) === notFulfilled
}

export function readFulfilledStaleTimeSeconds(
  staleTime: AsyncIterable<number>
): number | null {
  const iterator = staleTime[Symbol.asyncIterator]()
  let staleTimeSeconds: number | undefined
  while (true) {
    const chunk = readFulfilledValue(iterator.next(), undefined)
    if (chunk === undefined || chunk.done) break
    staleTimeSeconds = chunk.value
  }
  return staleTimeSeconds === undefined || isNaN(staleTimeSeconds)
    ? null
    : staleTimeSeconds
}
