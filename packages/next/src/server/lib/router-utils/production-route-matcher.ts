import type { RouteMatch } from '../../route-matches/route-match'
import type { FilesystemDynamicRoute, setupFsCheck } from './filesystem'

type Candidate = {
  route: FilesystemDynamicRoute
  priority: number
}

/** Narrow the filesystem router's ordered matchers without creating new ones. */
export function createProductionRouteMatcher(
  fsChecker: Awaited<ReturnType<typeof setupFsCheck>>
) {
  const byPrefix = new Map<string, Candidate[]>()
  for (const [priority, route] of fsChecker.getDynamicRoutes().entries()) {
    // Data URLs always go through resolveRoutes.
    if ('dataRouteRegex' in route) continue

    let prefix = ''
    for (const segment of route.page.split('/').slice(1, 3)) {
      if (
        !segment ||
        segment.includes('[') ||
        segment.includes('(') ||
        segment.includes('*')
      ) {
        break
      }
      prefix += `/${segment}`
    }
    let candidates = byPrefix.get(prefix)
    if (!candidates) {
      candidates = []
      byPrefix.set(prefix, candidates)
    }
    candidates.push({ route, priority })
  }

  // `publicFolderItems` stores `encodeURIPath` keys, which percent-encode
  // RFC 3986 path-legal characters (`+`, `@`, `:`, etc.) that browsers send
  // unencoded. Decode those keys once so `public/` still shadows routes.
  let decodedPublicItems: Set<string> | undefined
  for (const item of fsChecker.publicFolderItems) {
    if (!item.includes('%')) continue
    try {
      const decoded = item.split('/').map(decodeURIComponent).join('/')
      if (decoded !== item) {
        decodedPublicItems ??= new Set()
        decodedPublicItems.add(decoded)
      }
    } catch {}
  }

  const wildcard = byPrefix.get('')
  return function matchRoute(pathname: string): RouteMatch | undefined {
    if (
      fsChecker.publicFolderItems.has(pathname) ||
      decodedPublicItems?.has(pathname) ||
      fsChecker.staticMetadataFiles.has(pathname)
    ) {
      return
    }

    let page = pathname
    let params: RouteMatch['params']
    if (
      !fsChecker.appFiles.has(pathname) &&
      !fsChecker.pageFiles.has(pathname)
    ) {
      // Prefix length alone doesn't determine precedence. Keep the earliest
      // match in filesystem order, including routes we can't invoke directly.
      let firstMatch = Infinity
      const firstSegmentEnd = pathname.indexOf('/', 1)
      const secondSegmentEnd =
        firstSegmentEnd === -1 ? -1 : pathname.indexOf('/', firstSegmentEnd + 1)
      const candidates = [
        firstSegmentEnd === -1
          ? undefined
          : byPrefix.get(
              secondSegmentEnd === -1
                ? pathname
                : pathname.slice(0, secondSegmentEnd)
            ),
        byPrefix.get(
          firstSegmentEnd === -1 ? pathname : pathname.slice(0, firstSegmentEnd)
        ),
        wildcard,
      ]
      for (const group of candidates) {
        if (!group) continue
        for (const { route, priority } of group) {
          if (priority >= firstMatch) break
          const matchedParams = route.match(pathname)
          if (matchedParams) {
            firstMatch = priority
            page = route.page
            params = matchedParams
            break
          }
        }
      }
      if (!params) return
    }

    const definition =
      fsChecker.getRouteDefinition('appFile', page, undefined) ??
      fsChecker.getRouteDefinition('pageFile', page, undefined)
    if (definition) return { definition, params }
  }
}
