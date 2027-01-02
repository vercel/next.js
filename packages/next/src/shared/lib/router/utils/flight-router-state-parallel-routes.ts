import type {
  FlightRouterState,
  FlightRouterStateParallelRoutes,
} from '../../app-router-types'

/**
 * Returns the `children` parallel route subtree of a {@link FlightRouterState}
 * segment, if any. Relies on the invariant that `children` is always at index
 * 0 (see {@link FlightRouterStateParallelRoutes}).
 */
export function getFlightRouterStateChildren(
  parallelRoutes: FlightRouterStateParallelRoutes
): FlightRouterState | undefined {
  const first = parallelRoutes[0]
  return first !== undefined && first[0] === 'children' ? first[1] : undefined
}

/**
 * Returns the subtree of the parallel route with the given key, if any.
 */
export function getFlightRouterStateParallelRoute(
  parallelRoutes: FlightRouterStateParallelRoutes,
  parallelRouteKey: string
): FlightRouterState | undefined {
  if (parallelRouteKey === 'children') {
    return getFlightRouterStateChildren(parallelRoutes)
  }
  for (const [key, tree] of parallelRoutes) {
    if (key === parallelRouteKey) {
      return tree
    }
  }
  return undefined
}

// The largest valid array index, as used by JavaScript object property order.
const MAX_ARRAY_INDEX = 2 ** 32 - 2

function getArrayIndexKeyValue(key: string): number | null {
  if (key !== '0' && !/^[1-9]\d*$/.test(key)) {
    return null
  }
  const value = Number(key)
  return value <= MAX_ARRAY_INDEX ? value : null
}

/**
 * Adds a parallel route to a {@link FlightRouterStateParallelRoutes} array
 * that is being built, keeping the `children` slot at index 0. Named slots
 * keep the order that the previous object representation enumerated: array
 * index keys first, sorted numerically, followed by other keys in insertion
 * order. The caller must not add the same key twice.
 */
export function addFlightRouterStateParallelRoute(
  parallelRoutes: FlightRouterStateParallelRoutes,
  parallelRouteKey: string,
  tree: FlightRouterState
): void {
  if (parallelRouteKey === 'children') {
    parallelRoutes.unshift([parallelRouteKey, tree])
    return
  }

  const index = getArrayIndexKeyValue(parallelRouteKey)
  if (index !== null) {
    for (let i = 0; i < parallelRoutes.length; i++) {
      const existingKey = parallelRoutes[i][0]
      if (existingKey === 'children') {
        continue
      }
      const existingIndex = getArrayIndexKeyValue(existingKey)
      if (existingIndex === null || index < existingIndex) {
        parallelRoutes.splice(i, 0, [parallelRouteKey, tree])
        return
      }
    }
  }

  parallelRoutes.push([parallelRouteKey, tree])
}
