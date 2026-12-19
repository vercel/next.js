import { relative } from 'path'
import { defaultConfig, type NextConfig } from '../../server/config-shared'
import { createValidFileMatcher } from '../../server/lib/find-page-file'
import {
  UNDERSCORE_GLOBAL_ERROR_ROUTE_ENTRY,
  UNDERSCORE_NOT_FOUND_ROUTE_ENTRY,
} from '../../shared/lib/entry-constants'
import { normalizePathSep } from '../../shared/lib/page-path/normalize-path-sep'
import { normalizeAppPath } from '../../shared/lib/router/utils/app-paths'
import { findDir } from '../find-pages-dir'
import { isAPIRoute } from '../is-api-route'
import { isAppPageRoute } from '../is-app-page-route'
import { isAppRouteRoute } from '../is-app-route-route'

const specialPages = new Set(['/_app', '/_document', '/_error', '/404', '/500'])

type Route = { route: string; file: string }

export type PagesRouterInventory = {
  pages: Route[]
  api: Route[]
  special: Route[]
  appPages: string[]
  appHandlers: string[]
  basePath: string
  distDir: string
  cacheComponents: boolean
  i18n: {
    defaultLocale: string
    locales: readonly string[]
    domainRouting: boolean
    localeDetection: boolean
  } | null
}

// Only explicit upgrade preparation needs a route inventory. Don't load the
// build graph or walk the application on the dev/build reminder path.
export async function inventoryPagesRouter(
  directory: string,
  config: NextConfig
): Promise<PagesRouterInventory | undefined> {
  const pagesDir = findDir(directory, 'pages')
  if (!pagesDir) return

  const { collectPagesFiles, getPageFromPath, discoverRoutes } =
    require('../../build/route-discovery') as typeof import('../../build/route-discovery')
  const pageExtensions = config.pageExtensions ?? defaultConfig.pageExtensions
  const pagesPaths = await collectPagesFiles(
    pagesDir,
    createValidFileMatcher(pageExtensions, undefined)
  )
  const pages: Route[] = []
  const api: Route[] = []
  const special: Route[] = []
  const root = normalizePathSep(relative(directory, pagesDir))
  for (const path of pagesPaths) {
    if (path.endsWith('.d.ts') && pageExtensions.includes('ts')) continue
    const route = getPageFromPath(path, pageExtensions)
    const entry = { route, file: root + normalizePathSep(path) }
    if (specialPages.has(route)) special.push(entry)
    else if (isAPIRoute(route)) api.push(entry)
    else pages.push(entry)
  }
  if (!pages.length) return

  // The flag is app-wide: preserve existing App routes too, including in
  // projects whose only App entry point is a Route Handler.
  const appDir = findDir(directory, 'app')
  const appPages = new Set<string>()
  const appHandlers = new Set<string>()
  if (appDir) {
    const { mappedAppPages } = await discoverRoutes({
      baseDir: directory,
      appDir,
      pageExtensions,
      isDev: false,
    })
    // Use mapped keys, not filenames: file-based metadata also builds as a handler.
    for (const key of Object.keys(mappedAppPages ?? {})) {
      if (
        key === UNDERSCORE_GLOBAL_ERROR_ROUTE_ENTRY ||
        key === UNDERSCORE_NOT_FOUND_ROUTE_ENTRY
      ) {
        continue
      }
      if (isAppPageRoute(key)) appPages.add(normalizeAppPath(key))
      if (isAppRouteRoute(key)) appHandlers.add(normalizeAppPath(key))
    }
  }

  // Only persist migration inputs. In particular, never serialize the
  // resolved Next config (which may include environment variables).
  const { i18n } = config
  return {
    pages,
    api,
    special,
    appPages: [...appPages],
    appHandlers: [...appHandlers],
    basePath: config.basePath ?? '',
    distDir: config.distDir ?? defaultConfig.distDir,
    cacheComponents: config.cacheComponents === true,
    i18n: i18n
      ? {
          defaultLocale: i18n.defaultLocale,
          locales: i18n.locales,
          domainRouting: !!i18n.domains?.length,
          localeDetection: i18n.localeDetection !== false,
        }
      : null,
  }
}
