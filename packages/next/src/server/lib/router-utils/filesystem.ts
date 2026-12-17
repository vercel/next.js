import type { NextConfigRuntime } from '../../config-shared'
import { buildProductionStaticAssetIndex } from '../../serve-static'
import type { PatchMatcher } from '../../../shared/lib/router/utils/path-match'
import type { MiddlewareRouteMatch } from '../../../shared/lib/router/utils/middleware-route-matcher'
import type { Params } from '../../request/params'
import type { RouteDefinition } from '../../route-definitions/route-definition'

import path from 'path'
import setupDebug from 'next/dist/compiled/debug'
import { LRUCache } from '../lru-cache'
import loadCustomRoutes, { type Rewrite } from '../../../lib/load-custom-routes'
import { modifyRouteRegex } from '../../../lib/redirect-status'
import { FileType, fileExists } from '../../../lib/file-exists'
import { isDynamicRoute } from '../../../shared/lib/router/utils'
import { getPathMatch } from '../../../shared/lib/router/utils/path-match'
import { getRouteRegex } from '../../../shared/lib/router/utils/route-regex'
import { getRouteMatcher } from '../../../shared/lib/router/utils/route-matcher'
import { pathHasPrefix } from '../../../shared/lib/router/utils/path-has-prefix'
import { normalizeLocalePath } from '../../../shared/lib/i18n/normalize-locale-path'
import { removePathPrefix } from '../../../shared/lib/router/utils/remove-path-prefix'
import { PageNotFoundError } from '../../../shared/lib/utils'
import { normalizeMetadataRoute } from '../../../lib/metadata/get-metadata-route'
import { RSCPathnameNormalizer } from '../../normalizers/request/rsc'
import { encodeURIPath } from '../../../shared/lib/encode-uri-path'
import { isMetadataRouteFile } from '../../../lib/metadata/is-metadata-route'
import { AppNormalizers } from '../../normalizers/built/app'
import { isAppPageRouteDefinition } from '../../route-definitions/app-page-route-definition'
import {
  getRouterFolders,
  readBuildOutput,
  setRouteDefinition,
  type BuildOutput,
  type FilesystemRouteDefinition,
} from './read-build-output'

export type { FilesystemDynamicRoute } from './read-build-output'

export type FsOutput = {
  type:
    | 'appFile'
    | 'pageFile'
    | 'nextImage'
    | 'publicFolder'
    | 'nextStaticFolder'
    | 'legacyStaticFolder'
    | 'devVirtualFsItem'

  itemPath: string
  fsPath?: string
  itemsRoot?: string
  locale?: string
  route?: RouteDefinition
  params?: Params
  didMatchLocalePrefixedPath?: boolean
  requestPath?: string
  error?: Error
}

const debug = setupDebug('next:router-server:filesystem')

export const buildCustomRoute = <T>(
  type: 'redirect' | 'header' | 'rewrite' | 'before_files_rewrite',
  item: T & { source: string },
  basePath?: string,
  caseSensitive?: boolean
): T & { match: PatchMatcher; check?: boolean; regex: string } => {
  const restrictedRedirectPaths = ['/_next'].map((p) =>
    basePath ? `${basePath}${p}` : p
  )
  let builtRegex = ''
  const match = getPathMatch(item.source, {
    strict: true,
    removeUnnamedParams: true,
    regexModifier: (regex: string) => {
      // TODO(as-any): pre-existing cast, not yet reviewed
      // eslint-disable-next-line @next/internal/no-as-any
      if (!(item as any).internal) {
        regex = modifyRouteRegex(
          regex,
          type === 'redirect' ? restrictedRedirectPaths : undefined
        )
      }
      builtRegex = regex
      return builtRegex
    },
    sensitive: caseSensitive,
  })

  return {
    ...item,
    regex: builtRegex,
    ...(type === 'rewrite' ? { check: true } : {}),
    match,
  }
}

// Measured retained cost of a cache entry beyond its strings (LRUNode,
// Map slot, string header): ~120 bytes. Counting it keeps the entry count
// bounded even when keys are short, so the budget approximates retained
// bytes.
const FS_LRU_ENTRY_OVERHEAD = 128
const FS_LRU_MAX_SIZE = 8 * 1024 * 1024

// The pathname passed to getItem is usually a V8 slice of the full request
// URL, and a sliced string retains its parent — including the query string —
// for as long as the cache holds the key. Store a flat copy instead.
// The JSON round-trip returns an equal string for every input (unlike a
// Buffer round-trip, which replaces lone surrogates), so distinct keys can
// never collide on the stored copy.
function flatKeyCopy(key: string): string {
  return JSON.parse(JSON.stringify(key))
}

// Cached result for paths that resolve to nothing. Not null, so that a
// cached miss can't be conflated with an uncached key (undefined).
const notFound = Symbol('not-found')

// Development has no build output to read. The dev server starts from the
// config's rules and fresh preview keys, and the dev bundler adds the files
// and routes as it finds them.
async function getDevelopmentDefaults(
  config: NextConfigRuntime
): Promise<BuildOutput> {
  return {
    buildId: 'development',
    customRoutes: await loadCustomRoutes(config),
    previewProps: {
      previewModeId: (require('crypto') as typeof import('crypto'))
        .randomBytes(16)
        .toString('hex'),
      previewModeSigningKey: (require('crypto') as typeof import('crypto'))
        .randomBytes(32)
        .toString('hex'),
      previewModeEncryptionKey: (require('crypto') as typeof import('crypto'))
        .randomBytes(32)
        .toString('hex'),
    },
    middlewareMatcher: () => false,
    publicFolderItems: new Set(),
    publicFiles: [],
    nextStaticFiles: [],
    hasLegacyStaticDir: false,
    edgeFunctions: new Set(),
    legacyStaticFolderItems: new Set(),
    nextStaticFolderItems: new Set(),
    appFiles: new Set(),
    pageFiles: new Set(),
    nextDataRoutes: new Set(),
    dynamicRoutes: [],
    routeDefinitions: { appFile: new Map(), pageFile: new Map() },
  }
}

export async function setupFsCheck(opts: {
  dir: string
  dev: boolean
  minimalMode?: boolean
  config: NextConfigRuntime
}) {
  const getItemsLru = !opts.dev
    ? new LRUCache<FsOutput | typeof notFound>(
        FS_LRU_MAX_SIZE,
        function length(value, key) {
          const size = FS_LRU_ENTRY_OVERHEAD + key.length
          if (value === notFound) {
            // Negative cache entries only retain their key.
            return size
          }
          return (
            size +
            (value.fsPath || '').length +
            value.itemPath.length +
            value.type.length
          )
        }
      )
    : undefined

  // Map normalized path to the file path. This is essential
  // for parallel and group routes as their original path
  // cannot be restored from the request path.
  // Example:
  // [normalized-path] -> [file-path]
  // /icon-<hash>.png -> .../app/@parallel/icon.png
  // /icon-<hash>.png -> .../app/(group)/icon.png
  // /icon.png -> .../app/icon.png
  const staticMetadataFiles = new Map<string, string>()

  const {
    distDir,
    publicFolderPath,
    nextStaticFolderPath,
    legacyStaticFolderPath,
  } = getRouterFolders(opts.dir, opts.config)

  const {
    buildId,
    previewProps,
    customRoutes,
    middlewareMatcher,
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
  } = opts.dev
    ? await getDevelopmentDefaults(opts.config)
    : await readBuildOutput(opts)

  const staticAssetIndex =
    opts.dev || opts.minimalMode
      ? undefined
      : buildProductionStaticAssetIndex({
          publicDir: publicFolderPath,
          publicFiles,
          nextStaticDir: nextStaticFolderPath,
          nextStaticFiles,
          generateEtags: opts.config.generateEtags !== false,
          basePath: opts.config.basePath || '',
        })

  const getRouteDefinition = (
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

  const appNormalizers = new AppNormalizers(distDir)

  const headers = customRoutes.headers.map((item) =>
    buildCustomRoute(
      'header',
      item,
      opts.config.basePath,
      opts.config.experimental.caseSensitiveRoutes
    )
  )
  const onMatchHeaders = customRoutes.onMatchHeaders.map((item) =>
    buildCustomRoute(
      'header',
      item,
      opts.config.basePath,
      opts.config.experimental.caseSensitiveRoutes
    )
  )
  const redirects = customRoutes.redirects.map((item) =>
    buildCustomRoute(
      'redirect',
      item,
      opts.config.basePath,
      opts.config.experimental.caseSensitiveRoutes
    )
  )
  const rewrites = {
    beforeFiles: customRoutes.rewrites.beforeFiles.map((item) =>
      buildCustomRoute('before_files_rewrite', item)
    ),
    afterFiles: customRoutes.rewrites.afterFiles.map((item) =>
      buildCustomRoute(
        'rewrite',
        item,
        opts.config.basePath,
        opts.config.experimental.caseSensitiveRoutes
      )
    ),
    fallback: customRoutes.rewrites.fallback.map((item) =>
      buildCustomRoute(
        'rewrite',
        item,
        opts.config.basePath,
        opts.config.experimental.caseSensitiveRoutes
      )
    ),
  }

  const { i18n } = opts.config

  const handleLocale = (pathname: string, locales?: string[]) => {
    let locale: string | undefined

    if (i18n) {
      const i18nResult = normalizeLocalePath(pathname, locales || i18n.locales)

      pathname = i18nResult.pathname
      locale = i18nResult.detectedLocale
    }
    return { locale, pathname }
  }

  debug('nextDataRoutes', nextDataRoutes)
  debug('dynamicRoutes', dynamicRoutes)
  debug('customRoutes', customRoutes)
  debug('publicFolderItems', publicFolderItems)
  debug('nextStaticFolderItems', nextStaticFolderItems)
  debug('pageFiles', pageFiles)
  debug('appFiles', appFiles)

  let ensureFn: (item: FsOutput) => Promise<void> | undefined

  const normalizers = {
    // Because we can't know if the app directory is enabled or not at this
    // stage, we assume that it is.
    rsc: new RSCPathnameNormalizer(),
  }

  return {
    headers,
    onMatchHeaders,
    rewrites,
    redirects,
    originalRedirects: customRoutes.originalRedirects,

    buildId,
    handleLocale,

    appFiles,
    pageFiles,
    publicFolderItems,
    staticAssetIndex,
    hasLegacyStaticDir,
    edgeFunctions,
    staticMetadataFiles,
    dynamicRoutes,
    nextDataRoutes,
    setRouteDefinitions(
      type: 'appFile' | 'pageFile',
      definitions: ReadonlyArray<RouteDefinition>
    ) {
      routeDefinitions[type].clear()
      for (const definition of definitions) {
        setRouteDefinition(
          routeDefinitions,
          type,
          definition.pathname,
          definition as FilesystemRouteDefinition
        )
      }
    },
    getRouteDefinition,

    exportPathMapRoutes: undefined as
      | undefined
      | ReturnType<typeof buildCustomRoute<Rewrite>>[],

    devVirtualFsItems: new Set<string>(),

    previewProps,
    middlewareMatcher: middlewareMatcher as MiddlewareRouteMatch | undefined,

    ensureCallback(fn: typeof ensureFn) {
      ensureFn = fn
    },

    async getItem(
      itemPath: string,
      requestPath?: string,
      preserveAppLocalePath = false
    ): Promise<FsOutput | null> {
      const originalItemPath = itemPath
      const itemKey = preserveAppLocalePath
        ? `app-locale:${originalItemPath}`
        : originalItemPath
      const lruResult = getItemsLru?.get(itemKey)

      if (lruResult !== undefined) {
        return lruResult === notFound ? null : lruResult
      }

      const { basePath } = opts.config

      const hasBasePath = pathHasPrefix(itemPath, basePath)

      // Return null if path doesn't start with basePath
      if (basePath && !hasBasePath) {
        return null
      }

      // Remove basePath if it exists.
      if (basePath && hasBasePath) {
        itemPath = removePathPrefix(itemPath, basePath) || '/'
      }

      // Simulate minimal mode requests by normalizing RSC and postponed
      // requests.
      if (opts.minimalMode) {
        if (normalizers.rsc.match(itemPath)) {
          itemPath = normalizers.rsc.normalize(itemPath, true)
        }
      }

      if (itemPath !== '/' && itemPath.endsWith('/')) {
        itemPath = itemPath.substring(0, itemPath.length - 1)
      }

      let decodedItemPath = itemPath

      try {
        decodedItemPath = decodeURIComponent(itemPath)
      } catch {}

      if (itemPath === '/_next/image') {
        return {
          itemPath,
          type: 'nextImage',
        }
      }

      if (opts.dev && isMetadataRouteFile(itemPath, [], false)) {
        const fsPath = staticMetadataFiles.get(itemPath)
        if (fsPath) {
          return {
            // "nextStaticFolder" sets Cache-Control
            // "no-cache, must-revalidate" on dev.
            type: 'nextStaticFolder',
            fsPath,
            itemPath: fsPath,
          }
        }
      }

      const itemsToCheck: Array<[Set<string>, FsOutput['type']]> = [
        [this.devVirtualFsItems, 'devVirtualFsItem'],
        [nextStaticFolderItems, 'nextStaticFolder'],
        [legacyStaticFolderItems, 'legacyStaticFolder'],
        [publicFolderItems, 'publicFolder'],
        [appFiles, 'appFile'],
        [pageFiles, 'pageFile'],
      ]

      for (let [items, type] of itemsToCheck) {
        let locale: string | undefined
        let didMatchLocalePrefixedPath = false
        let curItemPath = itemPath
        let curDecodedItemPath = decodedItemPath

        const isPageOrAppFile = type === 'pageFile' || type === 'appFile'

        if (i18n && type === 'appFile' && preserveAppLocalePath) {
          didMatchLocalePrefixedPath = Boolean(
            normalizeLocalePath(itemPath, i18n.locales).detectedLocale
          )
        } else if (i18n) {
          const localeResult = handleLocale(
            itemPath,
            // legacy behavior allows visiting static assets under
            // default locale but no other locale
            isPageOrAppFile
              ? undefined
              : [
                  i18n?.defaultLocale,
                  // default locales from domains need to be matched too
                  ...(i18n.domains?.map((item) => item.defaultLocale) || []),
                ]
          )

          if (localeResult.pathname !== curItemPath) {
            curItemPath = localeResult.pathname
            locale = localeResult.locale

            try {
              curDecodedItemPath = decodeURIComponent(curItemPath)
            } catch {}
          }
        }

        if (type === 'legacyStaticFolder') {
          if (!pathHasPrefix(curItemPath, '/static')) {
            continue
          }
          curItemPath = curItemPath.substring('/static'.length)

          try {
            curDecodedItemPath = decodeURIComponent(curItemPath)
          } catch {}
        }

        if (
          type === 'nextStaticFolder' &&
          !pathHasPrefix(curItemPath, '/_next/static')
        ) {
          continue
        }

        const nextDataPrefix = `/_next/data/${buildId}/`

        if (
          type === 'pageFile' &&
          curItemPath.startsWith(nextDataPrefix) &&
          curItemPath.endsWith('.json')
        ) {
          items = nextDataRoutes
          // remove _next/data/<build-id> prefix
          curItemPath = curItemPath.substring(nextDataPrefix.length - 1)

          // remove .json postfix
          curItemPath = curItemPath.substring(
            0,
            curItemPath.length - '.json'.length
          )
          const curLocaleResult = handleLocale(curItemPath)
          curItemPath =
            curLocaleResult.pathname === '/index'
              ? '/'
              : curLocaleResult.pathname

          locale = curLocaleResult.locale

          try {
            curDecodedItemPath = decodeURIComponent(curItemPath)
          } catch {}
        }

        // Only page and app outputs participate in route rendering. Public,
        // static, image, and virtual outputs are served as filesystem assets.
        const route = isPageOrAppFile
          ? getRouteDefinition(type, curItemPath, locale)
          : undefined

        let matchedItem = items.has(curItemPath)

        // check decoded variant as well
        if (!matchedItem && !opts.dev) {
          matchedItem = items.has(curDecodedItemPath)
          if (matchedItem) curItemPath = curDecodedItemPath
          else {
            // x-ref: https://github.com/vercel/next.js/issues/54008
            // There're cases that urls get decoded before requests, we should support both encoded and decoded ones.
            // e.g. nginx could decode the proxy urls, the below ones should be treated as the same:
            // decoded version: `/_next/static/chunks/pages/blog/[slug]-d4858831b91b69f6.js`
            // encoded version: `/_next/static/chunks/pages/blog/%5Bslug%5D-d4858831b91b69f6.js`
            try {
              // encode the special characters in the path and retrieve again to determine if path exists.
              const encodedCurItemPath = encodeURIPath(curItemPath)
              matchedItem = items.has(encodedCurItemPath)
            } catch {}
          }
        }

        if (matchedItem || opts.dev) {
          let fsPath: string | undefined
          let itemsRoot: string | undefined

          switch (type) {
            case 'nextStaticFolder': {
              itemsRoot = nextStaticFolderPath
              curItemPath = curItemPath.substring('/_next/static'.length)
              break
            }
            case 'legacyStaticFolder': {
              itemsRoot = legacyStaticFolderPath
              break
            }
            case 'publicFolder': {
              itemsRoot = publicFolderPath
              break
            }
            case 'appFile':
            case 'pageFile':
            case 'nextImage':
            case 'devVirtualFsItem': {
              break
            }
            default: {
              ;(type) satisfies never
            }
          }

          if (itemsRoot && curItemPath) {
            fsPath = path.posix.join(itemsRoot, curItemPath)
          }

          // dynamically check fs in development so we don't
          // have to wait on the watcher
          if (!matchedItem && opts.dev) {
            const isStaticAsset = (
              [
                'nextStaticFolder',
                'publicFolder',
                'legacyStaticFolder',
              ] as (typeof type)[]
            ).includes(type)

            if (isStaticAsset && itemsRoot) {
              let found = fsPath && (await fileExists(fsPath, FileType.File))

              if (!found) {
                try {
                  // In dev, we ensure encoded paths match
                  // decoded paths on the filesystem so check
                  // that variation as well
                  const tempItemPath = decodeURIComponent(curItemPath)
                  fsPath = path.posix.join(itemsRoot, tempItemPath)
                  found = await fileExists(fsPath, FileType.File)
                } catch {}

                if (!found) {
                  continue
                }
              }
            } else if (!isPageOrAppFile) {
              continue
            }
          }

          let error: Error | undefined

          if (opts.dev && isPageOrAppFile) {
            if (!route) {
              continue
            }

            const isAppFile = type === 'appFile'

            // Attempt to ensure the page/app file is compiled and ready.
            if (ensureFn) {
              const ensureItemPath = isAppFile
                ? normalizeMetadataRoute(curItemPath)
                : curItemPath

              try {
                await ensureFn({
                  type,
                  itemPath: ensureItemPath,
                  route,
                  requestPath,
                })
              } catch (err) {
                // A disappeared route is not a match. Compilation errors still
                // belong to this route and must render as a 500 downstream.
                if (err instanceof PageNotFoundError) {
                  continue
                }

                error = err instanceof Error ? err : new Error(String(err))
              }
            }
          }

          // i18n locales aren't matched for app dir
          if (type === 'appFile' && locale && locale !== i18n?.defaultLocale) {
            continue
          }

          if (isPageOrAppFile && !route && !matchedItem) {
            continue
          }

          let params: Params | undefined
          if (route && isAppPageRouteDefinition(route)) {
            // Parallel app routes can contribute multiple dynamic app paths
            // to one pathname. Preserve the params from the matching path.
            for (const appPath of route.appPaths) {
              const routePathname = appNormalizers.pathname.normalize(appPath)
              if (!isDynamicRoute(routePathname)) {
                continue
              }

              const routeParams = getRouteMatcher(getRouteRegex(routePathname))(
                curItemPath
              )

              if (routeParams) {
                params = routeParams
                break
              }
            }
          }

          const itemResult = {
            type,
            fsPath,
            locale,
            itemsRoot,
            // itemPath is usually a slice of the request URL too; keep a
            // flat copy so the cached value doesn't retain the full URL.
            itemPath: flatKeyCopy(curItemPath),
            route,
            params,
            didMatchLocalePrefixedPath,
            error,
          }

          getItemsLru?.set(flatKeyCopy(itemKey), itemResult)
          return itemResult
        }
      }

      getItemsLru?.set(flatKeyCopy(itemKey), notFound)
      return null
    },
    getDynamicRoutes() {
      // this should include data routes
      return this.dynamicRoutes
    },
    getMiddlewareMatchers() {
      return this.middlewareMatcher
    },
  }
}
