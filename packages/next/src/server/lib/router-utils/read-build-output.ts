import type { ProxyMatcher } from '../../../build/analysis/get-page-static-info'
import type {
  FunctionsConfigManifest,
  ManifestRoute,
  PreviewPropsManifest,
  RoutesManifest,
} from '../../../build'
import type { NextConfigRuntime } from '../../config-shared'
import type { MiddlewareManifest } from '../../../build/webpack/plugins/middleware-plugin'
import type { CustomRoutes } from '../../../lib/load-custom-routes'
import type { PatchMatcher } from '../../../shared/lib/router/utils/path-match'
import type { MiddlewareRouteMatch } from '../../../shared/lib/router/utils/middleware-route-matcher'
import type { __ApiPreviewProps } from '../../api-utils'
import type { RouteDefinition } from '../../route-definitions/route-definition'

import path from 'path'
import fs from 'fs/promises'
import * as Log from '../../../build/output/log'
import { isAPIRoute } from '../../../lib/is-api-route'
import { isAppPageRoute } from '../../../lib/is-app-page-route'
import { isAppRouteRoute } from '../../../lib/is-app-route-route'
import { recursiveReadDir } from '../../../lib/recursive-readdir'
import { addLocalePrefixToDataRouteRegex } from './build-data-route'
import {
  getSortedRoutes,
  isDynamicRoute,
} from '../../../shared/lib/router/utils'
import { getNamedRouteRegex } from '../../../shared/lib/router/utils/route-regex'
import { getRouteMatcher } from '../../../shared/lib/router/utils/route-matcher'
import { normalizeLocalePath } from '../../../shared/lib/i18n/normalize-locale-path'
import { getMiddlewareRouteMatcher } from '../../../shared/lib/router/utils/middleware-route-matcher'
import { getGoProxyMatcher } from '../native-proxy-matcher'
import {
  APP_PATH_ROUTES_MANIFEST,
  APP_PATHS_MANIFEST,
  BLOCKED_PAGES,
  BUILD_ID_FILE,
  FUNCTIONS_CONFIG_MANIFEST,
  MIDDLEWARE_MANIFEST,
  PAGES_MANIFEST,
  PREVIEW_PROPS_MANIFEST,
  ROUTES_MANIFEST,
} from '../../../shared/lib/constants'
import { normalizePathSep } from '../../../shared/lib/page-path/normalize-path-sep'
import { encodeURIPath } from '../../../shared/lib/encode-uri-path'
import { PagesNormalizers } from '../../normalizers/built/pages'
import { AppNormalizers } from '../../normalizers/built/app'
import { RouteKind } from '../../route-kind'
import { selectAppPageEntry } from '../../../shared/lib/router/utils/app-paths'
import { normalizeCatchAllRoutes } from './normalize-catchall-routes'

export type FilesystemRouteDefinition = RouteDefinition & {
  i18n?: {
    locale?: string
  }
}

export type FilesystemDynamicRoute = ManifestRoute & {
  kind: RouteKind
  /**
   * The path matcher that can be used to match paths against this route.
   */
  match: PatchMatcher
}

const buildFilesystemDynamicRoute = (
  page: string,
  kind: RouteKind
): FilesystemDynamicRoute => {
  const routeRegex = getNamedRouteRegex(page, {
    prefixRouteKeys: true,
    includePrefix: true,
    includeSuffix: true,
  })

  return {
    regex: routeRegex.re.toString(),
    namedRegex: routeRegex.namedRegex,
    routeKeys: routeRegex.routeKeys,
    match: getRouteMatcher(routeRegex),
    page,
    kind,
  }
}

const sortDynamicRoutes = (
  routes: FilesystemDynamicRoute[]
): FilesystemDynamicRoute[] => {
  const references = new Map<string, FilesystemDynamicRoute[]>()
  const pages: string[] = []

  for (const route of routes) {
    const existing = references.get(route.page)
    if (existing) {
      existing.push(route)
    } else {
      references.set(route.page, [route])
      pages.push(route.page)
    }
  }

  return getSortedRoutes(pages).flatMap((page) => references.get(page)!)
}

type RouteDefinitions = {
  appFile: Map<string, FilesystemRouteDefinition[]>
  pageFile: Map<string, FilesystemRouteDefinition[]>
}

export const lookupRouteDefinition = (
  routeDefinitions: RouteDefinitions,
  type: 'appFile' | 'pageFile',
  itemPath: string,
  locale: string | undefined
) => {
  const definitions = routeDefinitions[type].get(itemPath)
  if (!definitions?.length) return undefined

  if (type === 'pageFile') {
    return (
      definitions.find((definition) => definition.i18n?.locale === locale) ??
      definitions.find((definition) => !definition.i18n?.locale) ??
      definitions[0]
    )
  }

  return definitions[0]
}

export const setRouteDefinition = (
  routeDefinitions: RouteDefinitions,
  type: 'appFile' | 'pageFile',
  pathname: string,
  definition: FilesystemRouteDefinition
) => {
  const definitions = routeDefinitions[type].get(pathname)
  if (definitions) {
    definitions.push(definition)
  } else {
    routeDefinitions[type].set(pathname, [definition])
  }
}

// The app's folders the router reads: the build folder, and the three it
// serves files from.
export const getRouterFolders = (
  dir: string,
  config: Pick<NextConfigRuntime, 'distDir'>
) => {
  const distDir = path.join(dir, config.distDir)
  return {
    distDir,
    publicFolderPath: path.join(dir, 'public'),
    nextStaticFolderPath: path.join(distDir, 'static'),
    legacyStaticFolderPath: path.join(dir, 'static'),
  }
}

/**
 * What a production build left for the router: the files it can serve, its
 * routes with their matchers, and the rules from the routes manifest.
 */
export type BuildOutput = {
  buildId: string
  previewProps: __ApiPreviewProps
  /** Headers, redirects, and rewrites as the routes manifest has them. */
  customRoutes: CustomRoutes
  /**
   * Tells whether the proxy (middleware) runs for a request. Without a proxy
   * it is a function without parameters that matches no request, and callers
   * tell the two apart by the function's `length`.
   */
  middlewareMatcher: MiddlewareRouteMatch
  /** The declared patterns, including the default for a Proxy without a matcher. */
  proxyMatchers: ProxyMatcher[] | undefined
  /** Files in `public/`, as URL paths. */
  publicFolderItems: Set<string>
  /** Original filenames for Node's static asset index. */
  publicFiles: string[]
  nextStaticFiles: string[]
  hasLegacyStaticDir: boolean
  edgeFunctions: Set<string>
  /** Files in the legacy `static/` folder, as URL paths without `/static`. */
  legacyStaticFolderItems: Set<string>
  /** Files in the build's `static/` folder, as `/_next/static/...` paths. */
  nextStaticFolderItems: Set<string>
  /** Pathnames of App Router pages and route handlers. */
  appFiles: Set<string>
  /** Pathnames in the pages manifest, without a locale prefix. */
  pageFiles: Set<string>
  /** Pages that have a `/_next/data` endpoint. */
  nextDataRoutes: Set<string>
  /**
   * In matching order: the data routes of dynamic pages, then the sorted app
   * and pages routes.
   */
  dynamicRoutes: FilesystemDynamicRoute[]
  /** The routes behind `appFiles` and `pageFiles`, by pathname. */
  routeDefinitions: RouteDefinitions
}

/**
 * Reads a production build from disk: the build id, the files in `public/`,
 * the legacy `static/` folder and the build's `static/` folder, and the
 * build's manifests. Throws when there is no build or a manifest it needs is
 * missing, and warns when the app has a legacy `static/` folder.
 */
export async function readBuildOutput(opts: {
  dir: string
  config: Pick<NextConfigRuntime, 'distDir' | 'output' | 'i18n'>
}): Promise<BuildOutput> {
  // routes that have _next/data endpoints (SSG/SSP)
  const nextDataRoutes = new Set<string>()
  const publicFolderItems = new Set<string>()
  const nextStaticFolderItems = new Set<string>()
  const legacyStaticFolderItems = new Set<string>()

  const appFiles = new Set<string>()
  const pageFiles = new Set<string>()
  let dynamicRoutes: FilesystemDynamicRoute[] = []
  // Page and app outputs need route metadata for compilation and rendering.
  // Static assets remain plain filesystem matches.
  const routeDefinitions = {
    appFile: new Map<string, FilesystemRouteDefinition[]>(),
    pageFile: new Map<string, FilesystemRouteDefinition[]>(),
  }

  let middlewareMatcher: MiddlewareRouteMatch = () => false

  const {
    distDir,
    publicFolderPath,
    nextStaticFolderPath,
    legacyStaticFolderPath,
  } = getRouterFolders(opts.dir, opts.config)
  let buildId: string

  const pagesNormalizers = new PagesNormalizers(distDir)
  const appNormalizers = new AppNormalizers(distDir)

  const buildIdPath = path.join(opts.dir, opts.config.distDir, BUILD_ID_FILE)
  try {
    buildId = await fs.readFile(buildIdPath, 'utf8')
  } catch (err: any) {
    if (err.code !== 'ENOENT') throw err
    throw new Error(
      `Could not find a production build in the '${opts.config.distDir}' directory. Try building your app with 'next build' before starting the production server. https://nextjs.org/docs/messages/production-start-no-build-id`
    )
  }

  let publicFiles: string[] = []
  let nextStaticFiles: string[] = []
  let hasLegacyStaticDir = false
  try {
    publicFiles = await recursiveReadDir(publicFolderPath)
    for (const file of publicFiles) {
      // Ensure filename is encoded and normalized.
      publicFolderItems.add(encodeURIPath(normalizePathSep(file)))
    }
  } catch (err: any) {
    if (err.code !== 'ENOENT') {
      throw err
    }
  }

  try {
    for (const file of await recursiveReadDir(legacyStaticFolderPath)) {
      // Ensure filename is encoded and normalized.
      legacyStaticFolderItems.add(encodeURIPath(normalizePathSep(file)))
    }
    hasLegacyStaticDir = true
    Log.warn(
      `The static directory has been deprecated in favor of the public directory. https://nextjs.org/docs/messages/static-dir-deprecated`
    )
  } catch (err: any) {
    if (err.code !== 'ENOENT') {
      throw err
    }
  }

  try {
    nextStaticFiles = await recursiveReadDir(nextStaticFolderPath)
    for (const file of nextStaticFiles) {
      // Ensure filename is encoded and normalized.
      nextStaticFolderItems.add(
        path.posix.join('/_next/static', encodeURIPath(normalizePathSep(file)))
      )
    }
  } catch (err) {
    if (opts.config.output !== 'standalone') throw err
  }

  const routesManifestPath = path.join(distDir, ROUTES_MANIFEST)
  const previewPropsManifestPath = path.join(
    distDir,
    'server',
    PREVIEW_PROPS_MANIFEST
  )
  const middlewareManifestPath = path.join(
    distDir,
    'server',
    MIDDLEWARE_MANIFEST
  )
  const functionsConfigManifestPath = path.join(
    distDir,
    'server',
    FUNCTIONS_CONFIG_MANIFEST
  )
  const pagesManifestPath = path.join(distDir, 'server', PAGES_MANIFEST)
  const appPathsManifestPath = path.join(distDir, 'server', APP_PATHS_MANIFEST)
  const appRoutesManifestPath = path.join(distDir, APP_PATH_ROUTES_MANIFEST)

  const routesManifest = JSON.parse(
    await fs.readFile(routesManifestPath, 'utf8')
  ) as RoutesManifest

  const previewProps: __ApiPreviewProps = JSON.parse(
    await fs.readFile(previewPropsManifestPath, 'utf8')
  ) as PreviewPropsManifest

  const middlewareManifest = JSON.parse(
    await fs.readFile(middlewareManifestPath, 'utf8').catch(() => '{}')
  ) as MiddlewareManifest

  const edgeFunctions = new Set<string>()
  if (middlewareManifest.functions) {
    for (const page in middlewareManifest.functions) edgeFunctions.add(page)
  }

  const functionsConfigManifest = JSON.parse(
    await fs.readFile(functionsConfigManifestPath, 'utf8').catch(() => '{}')
  ) as FunctionsConfigManifest

  const pagesManifest = JSON.parse(await fs.readFile(pagesManifestPath, 'utf8'))
  const appPathsManifest = JSON.parse(
    await fs.readFile(appPathsManifestPath, 'utf8').catch(() => '{}')
  )
  const appRoutesManifest = JSON.parse(
    await fs.readFile(appRoutesManifestPath, 'utf8').catch(() => '{}')
  )
  const appDynamicRoutes: FilesystemDynamicRoute[] = []
  const appDynamicRoutePathnames = new Set<string>()
  const addAppDynamicRoute = (pathname: string, kind: RouteKind) => {
    if (!isDynamicRoute(pathname) || appDynamicRoutePathnames.has(pathname)) {
      return
    }

    appDynamicRoutePathnames.add(pathname)
    appDynamicRoutes.push(buildFilesystemDynamicRoute(pathname, kind))
  }

  for (const key of Object.keys(pagesManifest)) {
    const localeResult = opts.config.i18n
      ? normalizeLocalePath(key, opts.config.i18n.locales)
      : { pathname: key, detectedLocale: undefined }

    // ensure the non-locale version is in the set
    if (opts.config.i18n) {
      pageFiles.add(localeResult.pathname)
    } else {
      pageFiles.add(key)
    }

    if (!isAPIRoute(key) && BLOCKED_PAGES.includes(localeResult.pathname)) {
      continue
    }

    setRouteDefinition(routeDefinitions, 'pageFile', localeResult.pathname, {
      kind: isAPIRoute(key) ? RouteKind.PAGES_API : RouteKind.PAGES,
      pathname: localeResult.pathname,
      page: key,
      bundlePath: pagesNormalizers.bundlePath.normalize(key),
      filename: pagesNormalizers.filename.normalize(pagesManifest[key]),
      ...(opts.config.i18n
        ? {
            i18n: {
              locale: localeResult.detectedLocale,
            },
          }
        : undefined),
    } as FilesystemRouteDefinition)
  }
  for (const key of Object.keys(appRoutesManifest)) {
    appFiles.add(appRoutesManifest[key])
  }

  const appPages = Object.keys(appPathsManifest).filter((page) =>
    isAppPageRoute(page)
  )
  const allAppPaths: Record<string, string[]> = {}
  for (const page of appPages) {
    const pathname = appNormalizers.pathname.normalize(page)
    if (pathname in allAppPaths) allAppPaths[pathname].push(page)
    else allAppPaths[pathname] = [page]
  }
  normalizeCatchAllRoutes(allAppPaths, appNormalizers.pathname)
  for (const [pathname, appPaths] of Object.entries(allAppPaths)) {
    // Keep manifest order aligned with the module packaged for this route.
    const page = selectAppPageEntry(pathname, appPaths, (appPath) =>
      appNormalizers.pathname.normalize(appPath)
    )
    setRouteDefinition(routeDefinitions, 'appFile', pathname, {
      kind: RouteKind.APP_PAGE,
      pathname,
      page,
      bundlePath: appNormalizers.bundlePath.normalize(page),
      filename: appNormalizers.filename.normalize(appPathsManifest[page]),
      appPaths,
    } as FilesystemRouteDefinition)
    addAppDynamicRoute(pathname, RouteKind.APP_PAGE)
  }

  const appRouteHandlers = Object.keys(appPathsManifest).filter((page) =>
    isAppRouteRoute(page)
  )
  for (const page of appRouteHandlers) {
    const pathname = appNormalizers.pathname.normalize(page)
    setRouteDefinition(routeDefinitions, 'appFile', pathname, {
      kind: appPathsManifest[page].endsWith('.native.json')
        ? RouteKind.APP_ROUTE_GO
        : RouteKind.APP_ROUTE,
      pathname,
      page,
      bundlePath: appNormalizers.bundlePath.normalize(page),
      filename: appNormalizers.filename.normalize(appPathsManifest[page]),
    } as FilesystemRouteDefinition)
    addAppDynamicRoute(pathname, RouteKind.APP_ROUTE)
  }

  for (const route of routesManifest.dataRoutes) {
    if (isDynamicRoute(route.page)) {
      const routeRegex = getNamedRouteRegex(route.page, {
        prefixRouteKeys: true,
      })
      dynamicRoutes.push({
        ...route,
        regex: routeRegex.re.toString(),
        namedRegex: routeRegex.namedRegex,
        routeKeys: routeRegex.routeKeys,
        match: getRouteMatcher({
          // TODO: fix this in the manifest itself, must also be fixed in
          // upstream builder that relies on this
          re: opts.config.i18n
            ? new RegExp(
                addLocalePrefixToDataRouteRegex(route.dataRouteRegex, buildId)
              )
            : new RegExp(route.dataRouteRegex),
          groups: routeRegex.groups,
        }),
        kind: isAPIRoute(route.page) ? RouteKind.PAGES_API : RouteKind.PAGES,
      })
    }
    nextDataRoutes.add(route.page)
  }

  const filesystemDynamicRoutes: FilesystemDynamicRoute[] = [
    ...appDynamicRoutes,
  ]

  for (const route of routesManifest.dynamicRoutes) {
    // If a route is marked as skipInternalRouting, it's not for the internal
    // router, and instead has been added to support external routers.
    if (route.skipInternalRouting) {
      continue
    }

    // App routes were built from app-paths-manifest above with their
    // authoritative kind. routes-manifest also contains those paths, so
    // avoid registering a second copy that would be mistaken for Pages.
    if (appDynamicRoutePathnames.has(route.page)) {
      continue
    }

    filesystemDynamicRoutes.push({
      ...route,
      ...buildFilesystemDynamicRoute(
        route.page,
        isAPIRoute(route.page) ? RouteKind.PAGES_API : RouteKind.PAGES
      ),
    })
  }

  dynamicRoutes.push(...sortDynamicRoutes(filesystemDynamicRoutes))

  let proxyMatchers = middlewareManifest.middleware?.['/']?.matchers
  if (proxyMatchers) {
    middlewareMatcher = getMiddlewareRouteMatcher(proxyMatchers)
  } else if (functionsConfigManifest?.functions['/_middleware']) {
    const proxy = functionsConfigManifest.functions['/_middleware']
    const getMatcher =
      proxy.runtime === 'go' ? getGoProxyMatcher : getMiddlewareRouteMatcher
    proxyMatchers = proxy.matchers ?? [
      { regexp: '.*', originalSource: '/:path*' },
    ]
    middlewareMatcher = getMatcher(proxyMatchers)
  }

  const customRoutes: CustomRoutes = {
    redirects: routesManifest.redirects,
    rewrites: routesManifest.rewrites
      ? Array.isArray(routesManifest.rewrites)
        ? {
            beforeFiles: [],
            afterFiles: routesManifest.rewrites,
            fallback: [],
          }
        : routesManifest.rewrites
      : {
          beforeFiles: [],
          afterFiles: [],
          fallback: [],
        },
    headers: routesManifest.headers,
    onMatchHeaders: routesManifest.onMatchHeaders,
  }

  return {
    buildId,
    previewProps,
    customRoutes,
    middlewareMatcher,
    proxyMatchers,
    publicFolderItems,
    publicFiles,
    nextStaticFiles,
    hasLegacyStaticDir,
    edgeFunctions,
    legacyStaticFolderItems,
    nextStaticFolderItems,
    appFiles,
    pageFiles,
    nextDataRoutes,
    dynamicRoutes,
    routeDefinitions,
  }
}
