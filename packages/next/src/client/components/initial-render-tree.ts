import type React from 'react'
import type {
  CacheNode,
  FlightRouterState,
  ScrollRef,
} from '../../shared/lib/app-router-types'
import {
  PrefetchHint,
  SubtreePrefetchHints,
  propagateSubtreeBits,
} from '../../shared/lib/app-router-types'
import type {
  FullTransportData,
  FullTransportNode,
} from '../../shared/lib/rsc-transport'
import { transportSegmentToSegment } from '../../shared/lib/rsc-transport'
import { PAGE_SEGMENT_KEY } from '../../shared/lib/segment'
import {
  type SegmentRequestKey,
  ROOT_SEGMENT_REQUEST_KEY,
  appendSegmentRequestKeyPart,
  createSegmentRequestKeyPart,
} from '../../shared/lib/segment-cache/segment-value-encoding'
import type { VaryParams } from '../../shared/lib/segment-cache/vary-params-decoding'
import type { NormalizedSearch } from './segment-cache/cache-key'
import {
  type RSCSegmentData,
  type RefreshState,
  type RootRouteTree,
  type RouteTree,
  type RouteTreeAccumulator,
  createMetadataRouteTree,
  createRootRouteTree,
  createRouteTreeNode,
} from './segment-cache/route-tree'
import {
  type PartialVaryPath,
  getPartialVaryPath,
  getRenderedSearchFromVaryPath,
} from './segment-cache/vary-path'

export const DEFERRED = Symbol()

export type PendingDeferredRsc<T> = Promise<T> & {
  status: 'pending'
  resolve: (value: T, debugInfo: Array<any> | null) => void
  reject: (error: any, debugInfo: Array<any> | null) => void
  tag: Symbol
  _debugInfo: Array<any>
}

export type FulfilledDeferredRsc<T> = Promise<T> & {
  status: 'fulfilled'
  value: T
  resolve: (value: T, debugInfo: Array<any> | null) => void
  reject: (error: any, debugInfo: Array<any> | null) => void
  tag: Symbol
  _debugInfo: Array<any>
}

export type RejectedDeferredRsc<T> = Promise<T> & {
  status: 'rejected'
  reason: any
  resolve: (value: T, debugInfo: Array<any> | null) => void
  reject: (error: any, debugInfo: Array<any> | null) => void
  tag: Symbol
  _debugInfo: Array<any>
}

export type DeferredRsc<T extends React.ReactNode = React.ReactNode> =
  | PendingDeferredRsc<T>
  | FulfilledDeferredRsc<T>
  | RejectedDeferredRsc<T>

export function isDeferredRsc(value: any): value is DeferredRsc {
  return value && typeof value === 'object' && value.tag === DEFERRED
}

export function createCacheNode(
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

export function createRenderTree(
  routeTree: RouteTree<RSCSegmentData | null>,
  cacheNode: CacheNode
): RouteTree<CacheNode> {
  return {
    ...routeTree,
    refreshState: null,
    data: cacheNode,
    slots: null,
  }
}

export function createRouterStateForSegment<TData>(
  routeTree: RouteTree<TData>,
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

function hydrateTransportNode(
  node: FullTransportNode,
  requestKey: SegmentRequestKey,
  parentPartialVaryPath: PartialVaryPath | null,
  renderedSearch: NormalizedSearch,
  acc: RouteTreeAccumulator
): [FlightRouterState, RouteTree<CacheNode>] {
  let prefetchHints = node.h ?? 0
  const segment = transportSegmentToSegment(node.s)
  const tree = createRouteTreeNode<CacheNode>(
    segment,
    (prefetchHints & PrefetchHint.IsRootLayoutOrAbove) !== 0,
    requestKey,
    parentPartialVaryPath,
    renderedSearch,
    null,
    acc
  )
  const partialVaryPath = getPartialVaryPath(tree.varyPath)

  const childRoutes: { [parallelRouteKey: string]: FlightRouterState } = {}
  let slots: Map<string, RouteTree<CacheNode>> | null = null
  const transportChildren = node.c
  if (transportChildren !== undefined) {
    slots = new Map()
    for (const [parallelRouteKey, childNode] of transportChildren) {
      const childSegment = transportSegmentToSegment(childNode.s)
      const [childRoute, childTree] = hydrateTransportNode(
        childNode,
        appendSegmentRequestKeyPart(
          requestKey,
          parallelRouteKey,
          createSegmentRequestKeyPart(childSegment)
        ),
        partialVaryPath,
        renderedSearch,
        acc
      )
      slots.set(parallelRouteKey, childTree)
      childRoutes[parallelRouteKey] = childRoute
    }
  }

  if (node.d.r === null) {
    let propagated = prefetchHints & ~SubtreePrefetchHints
    if (slots !== null) {
      for (const childTree of slots.values()) {
        propagated = propagateSubtreeBits(propagated, childTree.prefetchHints)
      }
    }
    prefetchHints = propagated
  }

  tree.slots = slots
  tree.prefetchHints = prefetchHints
  tree.data = createCacheNode(node.d.r, null, null, 0)
  const renderNode = tree as RouteTree<CacheNode>

  return [
    createRouterStateForSegment(renderNode, childRoutes, null),
    renderNode,
  ]
}

export function hydrateInitialTransportData(
  transportData: FullTransportData,
  renderedSearch: NormalizedSearch
): {
  tree: FlightRouterState
  root: RootRouteTree<CacheNode>
} {
  const acc: RouteTreeAccumulator = {
    metadataVaryPath: null,
    treeDivergedFromBase: false,
  }
  const [tree, node] = hydrateTransportNode(
    transportData.t,
    ROOT_SEGMENT_REQUEST_KEY,
    null,
    renderedSearch,
    acc
  )
  if (acc.metadataVaryPath === null) {
    if (process.env.NODE_ENV !== 'production') {
      const { InvariantError } =
        require('../../shared/lib/invariant-error') as typeof import('../../shared/lib/invariant-error')
      throw new InvariantError(
        'Cannot key the head of a server response: its tree has no page segment.'
      )
    }
    throw new Error('')
  }
  return {
    tree,
    root: createRootRouteTree(
      node,
      createMetadataRouteTree(
        acc.metadataVaryPath,
        node.prefetchHints,
        createCacheNode(transportData.h.r, null, null, 0)
      )
    ),
  }
}
