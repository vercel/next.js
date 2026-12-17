import type {
  FlightRouterState,
  FlightRouterStateParallelRoutes,
} from '../../../shared/lib/app-router-types'
import { addFlightRouterStateParallelRoute } from '../../../shared/lib/router/utils/flight-router-state-parallel-routes'
import type { AppHistoryState } from './router-reducer-types'

/**
 * The app history state as read from `window.history.state`. It may have been
 * written by an older build of the app, whose router state tree stored the
 * parallel routes as an object keyed by slot name instead of an array of
 * `[parallelRouteKey, tree]` tuples.
 */
type StoredAppHistoryState = {
  tree: unknown
  renderedSearch: string
}

type LegacyFlightRouterState = [
  FlightRouterState[0],
  Record<string, LegacyFlightRouterState>,
  ...unknown[],
]

/**
 * Normalizes the app history state read from `window.history.state` before it
 * is passed to the router. Older builds stored the router state tree's
 * parallel routes as an object keyed by slot name; those trees are converted
 * (recursively) to the current array form, with `children` at index 0 and the
 * other slots in their object key order. A history state that is already in
 * the current form is returned as is.
 */
export function normalizeAppHistoryState(
  state: StoredAppHistoryState | null | undefined
): AppHistoryState | undefined {
  if (state === null || state === undefined) {
    return undefined
  }
  const tree = state.tree as FlightRouterState
  if (Array.isArray(tree[1])) {
    // History entries are written as a whole by one build, so an array at the
    // root means the entire tree is already in the current form.
    return state as AppHistoryState
  }
  return {
    ...state,
    tree: normalizeLegacyFlightRouterState(
      state.tree as LegacyFlightRouterState
    ),
  }
}

function normalizeLegacyFlightRouterState(
  tree: LegacyFlightRouterState
): FlightRouterState {
  const legacyParallelRoutes = tree[1]
  const parallelRoutes: FlightRouterStateParallelRoutes = []
  for (const parallelRouteKey of Object.keys(legacyParallelRoutes)) {
    addFlightRouterStateParallelRoute(
      parallelRoutes,
      parallelRouteKey,
      normalizeLegacyFlightRouterState(legacyParallelRoutes[parallelRouteKey])
    )
  }
  const normalizedTree = tree.slice() as FlightRouterState
  normalizedTree[1] = parallelRoutes
  return normalizedTree
}
