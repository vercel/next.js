import type { Group } from './route-regex'
import { DecodeError } from '../../utils'
import type { Params } from '../../../../server/request/params'
import { safeRouteMatcher } from './route-match-utils'
import { setOwn } from './own-property'

export interface RouteMatchFn {
  (pathname: string): false | Params
}

type RouteMatcherOptions = {
  // We only use the exec method of the RegExp object. This helps us avoid using
  // type assertions that the passed in properties are of the correct type.
  re: Pick<RegExp, 'exec'>
  groups: Record<string, Group>
}

function decodeParam(param: string): string {
  if (!param.includes('%')) return param
  try {
    return decodeURIComponent(param)
  } catch {
    throw new DecodeError('failed to decode param')
  }
}

export function getRouteMatcher({
  re,
  groups,
}: RouteMatcherOptions): RouteMatchFn {
  const groupEntries = Object.entries(groups)
  const rawMatcher = (pathname: string) => {
    const routeMatch = re.exec(pathname)
    if (!routeMatch) return false

    const params: Params = {}
    for (let i = 0; i < groupEntries.length; i++) {
      const [key, group] = groupEntries[i]
      const match = routeMatch[group.pos]
      if (match !== undefined) {
        setOwn(
          params,
          key,
          group.repeat ? match.split('/').map(decodeParam) : decodeParam(match)
        )
      }
    }

    return params
  }

  // Wrap with safe matcher to handle parameter cleaning
  return safeRouteMatcher(rawMatcher)
}
