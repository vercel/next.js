import type { FlightRouterState } from '../../../../shared/lib/app-router-types'
import { isInterceptionRouteAppPath } from '../../../../shared/lib/router/utils/interception-routes'

export function hasInterceptionRouteInCurrentTree([
  segment,
  parallelRoutes,
]: FlightRouterState): boolean {
  // Dynamic interception segments all have `'i'` as the second char (`di(...)` / `ci(...)`).
  if (
    Array.isArray(segment)
      ? segment[2][1] === 'i'
      : isInterceptionRouteAppPath(segment)
  ) {
    return true
  }

  for (const key in parallelRoutes) {
    if (hasInterceptionRouteInCurrentTree(parallelRoutes[key])) {
      return true
    }
  }

  return false
}
