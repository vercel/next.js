'use turbopack: no side effects'

import { AppStage } from './types'
import type {
  NormalizedPathname,
  NormalizedSearch,
  NormalizedNextUrl,
} from './cache-key'
import type { RouteTree } from './route-tree'
import type { SegmentRequestKey } from '../../../shared/lib/segment-cache/segment-value-encoding'
import {
  readVaryParams,
  SEARCH_PARAMS_VARY_ID,
  type VaryParamId,
  type VaryParams,
} from '../../../shared/lib/segment-cache/vary-params-decoding'

export type FallbackType = { __brand: 'Fallback' }
export const Fallback = {} as FallbackType

type Opaque<T, K> = T & { __brand: K }

export type VaryPathNode = {
  id: VaryParamId | null
  value: string | null | FallbackType
  isRootParam: boolean
  parent: VaryPathNode | null
}

export type RouteVaryPath = Opaque<
  {
    id: null
    value: NormalizedPathname
    isRootParam: false
    parent: {
      id: typeof SEARCH_PARAMS_VARY_ID
      value: NormalizedSearch
      isRootParam: false
      parent: {
        id: null
        value: NormalizedNextUrl | null | FallbackType
        isRootParam: false
        parent: null
      }
    }
  },
  'RouteVaryPath'
>

export type VaryPath = Opaque<
  {
    id: null
    value: SegmentRequestKey
    isRootParam: false
    parent: VaryPathNode | null
  },
  'VaryPath'
>

export type PartialVaryPath = Opaque<VaryPathNode, 'PartialVaryPath'>

function createNode(
  id: VaryParamId | null,
  value: string | null | FallbackType,
  isRootParam: boolean,
  parent: VaryPathNode | null
): VaryPathNode {
  return { id, value, isRootParam, parent }
}

export function getRouteVaryPath(
  pathname: NormalizedPathname,
  search: NormalizedSearch,
  nextUrl: NormalizedNextUrl | null
): RouteVaryPath {
  return createNode(
    null,
    pathname,
    false,
    createNode(
      SEARCH_PARAMS_VARY_ID,
      search,
      false,
      createNode(null, nextUrl, false, null)
    )
  ) as RouteVaryPath
}

export function getFulfilledRouteVaryPath(
  pathname: NormalizedPathname,
  search: NormalizedSearch,
  nextUrl: NormalizedNextUrl | null,
  couldBeIntercepted: boolean
): RouteVaryPath {
  return createNode(
    null,
    pathname,
    false,
    createNode(
      SEARCH_PARAMS_VARY_ID,
      search,
      false,
      createNode(null, couldBeIntercepted ? nextUrl : Fallback, false, null)
    )
  ) as RouteVaryPath
}

export function appendLayoutVaryPath(
  parentPath: PartialVaryPath | null,
  cacheKey: string,
  paramName: string,
  isRootParam: boolean
): PartialVaryPath {
  return createNode(
    paramName,
    cacheKey,
    isRootParam,
    parentPath
  ) as PartialVaryPath
}

export function finalizeVaryPath(
  requestKey: SegmentRequestKey,
  searchParams: NormalizedSearch | FallbackType | null,
  partialVaryPath: PartialVaryPath | null
): VaryPath {
  const parent =
    searchParams !== null
      ? createNode(SEARCH_PARAMS_VARY_ID, searchParams, false, partialVaryPath)
      : partialVaryPath
  return createNode(null, requestKey, false, parent) as VaryPath
}

export function getPartialVaryPath(
  finalizedVaryPath: VaryPath
): PartialVaryPath | null {
  const parent = finalizedVaryPath.parent
  return (
    parent !== null && parent.id === SEARCH_PARAMS_VARY_ID
      ? parent.parent
      : parent
  ) as PartialVaryPath | null
}

export function getSegmentVaryPathForRequest<TData>(
  stage: AppStage,
  tree: RouteTree<TData>
): VaryPath {
  return stage === AppStage.Shell ? tree.shellVaryPath : tree.varyPath
}

function replaceSearchParams(
  originalVaryPath: VaryPath,
  search: NormalizedSearch | FallbackType
): VaryPath {
  const parent = originalVaryPath.parent
  return parent !== null && parent.id === SEARCH_PARAMS_VARY_ID
    ? finalizeVaryPath(
        originalVaryPath.value,
        search,
        parent.parent as PartialVaryPath | null
      )
    : originalVaryPath
}

export function getStaticSegmentVaryPathForRequest<TData>(
  stage: AppStage,
  tree: RouteTree<TData>
): VaryPath {
  return stage === AppStage.Shell
    ? tree.shellVaryPath
    : replaceSearchParams(tree.varyPath, Fallback)
}

export function cloneVaryPathWithNewSearchParams(
  originalVaryPath: VaryPath,
  newSearch: NormalizedSearch
): VaryPath {
  return replaceSearchParams(originalVaryPath, newSearch)
}

export function getRenderedSearchFromVaryPath(
  varyPath: VaryPath
): NormalizedSearch | null {
  for (
    let node: VaryPathNode | null = varyPath;
    node !== null;
    node = node.parent
  ) {
    if (node.id === SEARCH_PARAMS_VARY_ID) {
      return typeof node.value === 'string'
        ? (node.value as NormalizedSearch)
        : null
    }
  }
  return null
}

export const enum ParamsChange {
  None,
  SearchParams,
  PathParam,
}

export function compareParams(
  currentVaryPath: VaryPath,
  nextVaryPath: VaryPath
): ParamsChange {
  let current: VaryPathNode | null = currentVaryPath
  let next: VaryPathNode | null = nextVaryPath
  let change = ParamsChange.None
  while (current !== null && next !== null) {
    if (current.value !== next.value && current.id !== null) {
      if (current.id === SEARCH_PARAMS_VARY_ID) {
        change = ParamsChange.SearchParams
      } else {
        return ParamsChange.PathParam
      }
    }
    current = current.parent
    next = next.parent
  }
  return change
}

export function didReadChangedParam(
  currentVaryPath: VaryPath,
  nextVaryPath: VaryPath,
  varyParams: VaryParams | null
): boolean {
  let current: VaryPathNode | null = currentVaryPath
  let next: VaryPathNode | null = nextVaryPath
  let total: Set<VaryParamId> | null = null
  while (current !== null && next !== null) {
    if (current.value !== next.value && current.id !== null) {
      if (total === null) {
        if (
          varyParams === null ||
          (total = readVaryParams(varyParams)) === null
        ) {
          return true
        }
      }
      if (total.has(current.id)) return true
    }
    current = current.parent
    next = next.parent
  }
  return false
}

function cloneVaryPath(
  original: VaryPathNode,
  varyParams: Set<VaryParamId> | null
): VaryPath {
  const keep =
    original.id === null ||
    (varyParams !== null ? varyParams.has(original.id) : original.isRootParam)
  return createNode(
    original.id,
    keep ? original.value : Fallback,
    original.isRootParam,
    original.parent === null ? null : cloneVaryPath(original.parent, varyParams)
  ) as VaryPath
}

export function getFulfilledSegmentVaryPath(
  original: VaryPathNode,
  varyParams: Set<VaryParamId>
): VaryPath {
  return cloneVaryPath(original, varyParams)
}

export function getShellSegmentVaryPath(original: VaryPathNode): VaryPath {
  return cloneVaryPath(original, null)
}
