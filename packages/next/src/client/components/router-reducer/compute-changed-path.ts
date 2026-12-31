'use turbopack: no side effects'

import type {
  FlightRouterState,
  Segment,
} from '../../../shared/lib/app-router-types'
import { INTERCEPTION_ROUTE_MARKERS } from '../../../shared/lib/router/utils/interception-routes'
import type { Params } from '../../../server/request/params'
import {
  isGroupSegment,
  DEFAULT_SEGMENT_KEY,
  PAGE_SEGMENT_KEY,
} from '../../../shared/lib/segment'

const removeLeadingSlash = (segment: string): string =>
  segment[0] === '/' ? segment.slice(1) : segment

const segmentToPathname = (segment: Segment): string =>
  typeof segment === 'string'
    ? // 'children' is not a valid path -- it's technically a parallel route that corresponds with the current segment's page
      // if we don't skip it, then the computed pathname might be something like `/children` which doesn't make sense.
      segment === 'children'
      ? ''
      : segment
    : segment[1]

export const segmentToSourcePagePathname = (segment: Segment): string => {
  if (typeof segment === 'string') {
    return segment === 'children'
      ? ''
      : segment === PAGE_SEGMENT_KEY
        ? 'page'
        : segment
  }

  const [paramName, , dynamicParamType] = segment
  // Maps DynamicParamTypesShort to its source App Router folder syntax:
  //   'oc'          -> `[[...${paramName}]]`          (optional catch-all)
  //   'd'           -> `[${paramName}]`               (dynamic)
  //   'c'           -> `[...${paramName}]`            (catch-all)
  //   'di(<marker>)' -> `(<marker>)[${paramName}]`    (intercepted dynamic: (.), (..), (..)(..), (...))
  //   'ci(<marker>)' -> `(<marker>)[...${paramName}]` (intercepted catch-all: (.), (..), (..)(..), (...))
  // For non-'oc' types, `slice(2)` is '' for 'd'/'c' and the interception marker for 'di*'/'ci*'.
  if (dynamicParamType === 'oc') {
    return `[[...${paramName}]]`
  }
  const prefix = dynamicParamType.slice(2)
  return `${prefix}[${dynamicParamType[0] === 'c' ? '...' : ''}${paramName}]`
}

function normalizeSegments(segments: string[]): string {
  let out = ''
  for (let s of segments) {
    s = removeLeadingSlash(s)
    if (s && !isGroupSegment(s)) {
      out += '/' + s
    }
  }
  return out || '/'
}

function visitParallelRoutes<T>(
  parallelRoutes: Record<string, FlightRouterState> | undefined,
  visit: (child: FlightRouterState) => T | undefined
): T | undefined {
  if (!parallelRoutes) return undefined
  if (parallelRoutes.children) {
    const res = visit(parallelRoutes.children)
    if (res !== undefined) return res
  }
  for (const key in parallelRoutes) {
    if (key !== 'children') {
      const res = visit(parallelRoutes[key])
      if (res !== undefined) return res
    }
  }
  return undefined
}

export function extractPathFromFlightRouterState(
  flightRouterState: FlightRouterState
): string | undefined {
  const segment = Array.isArray(flightRouterState[0])
    ? flightRouterState[0][1]
    : flightRouterState[0]

  if (
    segment === DEFAULT_SEGMENT_KEY ||
    INTERCEPTION_ROUTE_MARKERS.some((m) => segment.startsWith(m))
  ) {
    return undefined
  }
  if (segment === PAGE_SEGMENT_KEY) return ''

  const segments = [segmentToPathname(segment)]
  const parallelRoutes = flightRouterState[1]

  const childrenPath = parallelRoutes?.children
    ? extractPathFromFlightRouterState(parallelRoutes.children)
    : undefined

  if (childrenPath !== undefined) {
    segments.push(childrenPath)
  } else {
    for (const key in parallelRoutes) {
      if (key !== 'children') {
        const childPath = extractPathFromFlightRouterState(parallelRoutes[key])
        if (childPath !== undefined) {
          segments.push(childPath)
        }
      }
    }
  }

  return normalizeSegments(segments)
}

function extractSourcePageSegmentsFromFlightRouterState(
  flightRouterState: FlightRouterState
): string[] | undefined {
  const segment = segmentToSourcePagePathname(flightRouterState[0])
  if (segment === DEFAULT_SEGMENT_KEY) {
    return undefined
  }
  if (segment === 'page') {
    return [segment]
  }

  const childPath = visitParallelRoutes(
    flightRouterState[1],
    extractSourcePageSegmentsFromFlightRouterState
  )
  return childPath === undefined
    ? undefined
    : segment === ''
      ? childPath
      : [removeLeadingSlash(segment), ...childPath]
}

export function extractSourcePageFromFlightRouterState(
  flightRouterState: FlightRouterState
): string | undefined {
  const segments =
    extractSourcePageSegmentsFromFlightRouterState(flightRouterState)
  return segments ? `/${segments.join('/')}` : undefined
}

function computeChangedPathImpl(
  treeA: FlightRouterState,
  treeB: FlightRouterState
): string | null {
  const [segmentA, parallelRoutesA] = treeA
  const [segmentB, parallelRoutesB] = treeB

  const normalizedSegmentA = segmentToPathname(segmentA)
  const normalizedSegmentB = segmentToPathname(segmentB)

  if (
    INTERCEPTION_ROUTE_MARKERS.some(
      (m) =>
        normalizedSegmentA.startsWith(m) || normalizedSegmentB.startsWith(m)
    )
  ) {
    return ''
  }

  // Param types and static sibling hints don't affect the resulting pathname,
  // so only compare the segment name and param value.
  // TODO: computeChangedPath is only used to compute the Next-Url header.
  // We should refactor this data structure to be lower cardinality. For example
  // it doesn't need to include any of the concrete param values, just the
  // route structure.
  const didPathChange =
    typeof segmentA === 'string' || typeof segmentB === 'string'
      ? segmentA !== segmentB
      : segmentA[0] !== segmentB[0] || segmentA[1] !== segmentB[1]
  if (
    didPathChange ||
    // A change to the page's search params counts, too. (They used to be part
    // of the page segment string.)
    (segmentA === PAGE_SEGMENT_KEY && treeA[5] !== treeB[5])
  ) {
    // once we find where the tree changed, we compute the rest of the path by traversing the tree
    return extractPathFromFlightRouterState(treeB) ?? ''
  }

  for (const key in parallelRoutesA) {
    if (parallelRoutesB[key]) {
      const changedPath = computeChangedPathImpl(
        parallelRoutesA[key],
        parallelRoutesB[key]
      )
      if (changedPath !== null) {
        return `${normalizedSegmentB}/${changedPath}`
      }
    }
  }

  return null
}

export function computeChangedPath(
  treeA: FlightRouterState,
  treeB: FlightRouterState
): string | null {
  const changedPath = computeChangedPathImpl(treeA, treeB)
  // lightweight normalization to remove route groups
  return changedPath == null || changedPath === '/'
    ? changedPath
    : normalizeSegments(changedPath.split('/'))
}

/**
 * Recursively extracts dynamic parameters from FlightRouterState.
 */
export function getSelectedParams(
  currentTree: FlightRouterState,
  params: Params = {}
): Params {
  for (const parallelRoute of Object.values(currentTree[1])) {
    const segment = parallelRoute[0]
    const isDynamic = Array.isArray(segment)
    const segmentValue = isDynamic ? segment[1] : segment
    if (!segmentValue || segmentValue === PAGE_SEGMENT_KEY) continue

    if (isDynamic) {
      // Ensure catchAll and optional catchall are turned into an array
      params[segment[0]] =
        segment[2] === 'c' || segment[2] === 'oc'
          ? segment[1].split('/')
          : segment[1]
    }

    params = getSelectedParams(parallelRoute, params)
  }

  return params
}
