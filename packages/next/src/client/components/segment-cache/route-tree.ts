'use turbopack: no side effects'

import type React from 'react'
import type {
  FlightRouterState,
  Segment,
} from '../../../shared/lib/app-router-types'
import {
  PrefetchHint,
  StaticAttemptHints,
} from '../../../shared/lib/app-router-types'
import { PAGE_SEGMENT_KEY } from '../../../shared/lib/segment'
import {
  type SegmentRequestKey,
  HEAD_REQUEST_KEY,
  ROOT_SEGMENT_REQUEST_KEY,
  appendSegmentRequestKeyPart,
  createSegmentRequestKeyPart,
} from '../../../shared/lib/segment-cache/segment-value-encoding'
import type { VaryParams } from '../../../shared/lib/segment-cache/vary-params-decoding'
import type { NormalizedSearch } from './cache-key'
import {
  type PartialVaryPath,
  type VaryPath,
  appendLayoutVaryPath,
  finalizeVaryPath,
  getPartialVaryPath,
  getShellSegmentVaryPath,
} from './vary-path'

export type RSCSegmentData = {
  rsc: React.ReactNode
  isPartial: boolean
  varyParams: VaryParams | null
  staleTimeSeconds: number | null
}

export type RefreshState = {
  canonicalUrl: string
  renderedSearch: NormalizedSearch
}

export type RouteTree<TData> = {
  requestKey: SegmentRequestKey
  segment: Segment
  varyPath: VaryPath
  shellVaryPath: VaryPath
  refreshState: RefreshState | null
  data: TData
  slots: null | Map<string, RouteTree<TData>>
  prefetchHints: number
}

export type RootRouteTree<TData> = {
  tree: RouteTree<TData>
  head: RouteTree<TData>
}

export type RouteTreeAccumulator = {
  metadataVaryPath: VaryPath | null
  treeDivergedFromBase: boolean
}

export function createRootRouteTree<TData>(
  tree: RouteTree<TData>,
  head: RouteTree<TData>
): RootRouteTree<TData> {
  return { tree, head }
}

export function getHeadRequestKey(
  pageRequestKey: SegmentRequestKey
): SegmentRequestKey {
  return (pageRequestKey + HEAD_REQUEST_KEY) as SegmentRequestKey
}

export function createMetadataRouteTree<TData>(
  metadataVaryPath: VaryPath,
  rootPrefetchHints: number,
  data: TData
): RouteTree<TData> {
  return {
    requestKey: metadataVaryPath.value,
    segment: HEAD_REQUEST_KEY,
    shellVaryPath: getShellSegmentVaryPath(metadataVaryPath),
    refreshState: null,
    data,
    varyPath: metadataVaryPath,
    slots: null,
    prefetchHints: rootPrefetchHints & StaticAttemptHints,
  }
}

export function createRouteTreeNode<TData>(
  originalSegment: Segment,
  isRootParam: boolean,
  requestKey: SegmentRequestKey,
  parentPartialVaryPath: PartialVaryPath | null,
  renderedSearch: NormalizedSearch,
  refreshState: RefreshState | null,
  acc: RouteTreeAccumulator
): RouteTree<TData | null> {
  let segment: Segment
  let partialVaryPath: PartialVaryPath | null
  let varyPath: VaryPath
  if (Array.isArray(originalSegment)) {
    partialVaryPath = appendLayoutVaryPath(
      parentPartialVaryPath,
      originalSegment[1],
      originalSegment[0],
      isRootParam
    )
    varyPath = finalizeVaryPath(requestKey, null, partialVaryPath)
    segment = originalSegment
  } else {
    partialVaryPath = parentPartialVaryPath
    if (requestKey.endsWith(PAGE_SEGMENT_KEY)) {
      segment = PAGE_SEGMENT_KEY
      varyPath = finalizeVaryPath(requestKey, renderedSearch, partialVaryPath)
      if (refreshState === null && acc.metadataVaryPath === null) {
        acc.metadataVaryPath = finalizeVaryPath(
          getHeadRequestKey(requestKey),
          renderedSearch,
          partialVaryPath
        )
      }
    } else {
      segment = originalSegment
      varyPath = finalizeVaryPath(requestKey, null, partialVaryPath)
    }
  }
  return {
    requestKey,
    segment,
    shellVaryPath: getShellSegmentVaryPath(varyPath),
    refreshState,
    data: null,
    varyPath,
    slots: null,
    prefetchHints: 0,
  }
}

export function convertRootFlightRouterStateToRouteTree(
  flightRouterState: FlightRouterState,
  renderedSearch: NormalizedSearch,
  acc: RouteTreeAccumulator
): RouteTree<null> {
  return convertFlightRouterStateToRouteTree(
    flightRouterState,
    ROOT_SEGMENT_REQUEST_KEY,
    null,
    renderedSearch,
    acc
  )
}

export function rebaseInactiveRouteTree<TData>(
  treeToRebase: RouteTree<TData>
): RouteTree<null> {
  let slots: Map<string, RouteTree<null>> | null = null
  if (treeToRebase.slots !== null) {
    slots = new Map()
    for (const [parallelRouteKey, child] of treeToRebase.slots) {
      slots.set(parallelRouteKey, rebaseInactiveRouteTree(child))
    }
  }
  return {
    requestKey: treeToRebase.requestKey,
    segment: treeToRebase.segment,
    varyPath: treeToRebase.varyPath,
    shellVaryPath: treeToRebase.shellVaryPath,
    refreshState: treeToRebase.refreshState,
    data: null,
    slots,
    prefetchHints: treeToRebase.prefetchHints,
  }
}

export function convertFlightRouterStateToRouteTree(
  flightRouterState: FlightRouterState,
  requestKey: SegmentRequestKey,
  parentPartialVaryPath: PartialVaryPath | null,
  parentRenderedSearch: NormalizedSearch,
  acc: RouteTreeAccumulator
): RouteTree<null> {
  const originalSegment = flightRouterState[0]
  const isRootParam =
    ((flightRouterState[4] ?? 0) & PrefetchHint.IsRootLayoutOrAbove) !== 0
  const compressedRefreshState = flightRouterState[2] ?? null
  const refreshState =
    compressedRefreshState !== null
      ? {
          canonicalUrl: compressedRefreshState[0] as string,
          renderedSearch: compressedRefreshState[1] as NormalizedSearch,
        }
      : null
  const renderedSearch =
    refreshState !== null ? refreshState.renderedSearch : parentRenderedSearch

  const tree = createRouteTreeNode<null>(
    originalSegment,
    isRootParam,
    requestKey,
    parentPartialVaryPath,
    renderedSearch,
    refreshState,
    acc
  )
  const partialVaryPath = getPartialVaryPath(tree.varyPath)

  let slots: Map<string, RouteTree<null>> | null = null
  const parallelRoutes = flightRouterState[1]
  for (const parallelRouteKey in parallelRoutes) {
    const childRouterState = parallelRoutes[parallelRouteKey]
    const childRequestKey = appendSegmentRequestKeyPart(
      requestKey,
      parallelRouteKey,
      createSegmentRequestKeyPart(childRouterState[0])
    )
    const childTree = convertFlightRouterStateToRouteTree(
      childRouterState,
      childRequestKey,
      partialVaryPath,
      renderedSearch,
      acc
    )
    if (slots === null) slots = new Map()
    slots.set(parallelRouteKey, childTree)
  }

  tree.slots = slots
  tree.prefetchHints = flightRouterState[4] ?? 0
  return tree
}

export function convertRouteTreeToFlightRouterState<TData>(
  routeTree: RouteTree<TData>
): FlightRouterState {
  const parallelRoutes: Record<string, FlightRouterState> = {}
  const slots = routeTree.slots
  if (slots !== null) {
    for (const [parallelRouteKey, childTree] of slots) {
      parallelRoutes[parallelRouteKey] =
        convertRouteTreeToFlightRouterState(childTree)
    }
  }
  const flightRouterState: FlightRouterState = [
    routeTree.segment,
    parallelRoutes,
    null,
    null,
  ]
  if (routeTree.prefetchHints !== 0) {
    flightRouterState[4] = routeTree.prefetchHints
  }
  return flightRouterState
}
