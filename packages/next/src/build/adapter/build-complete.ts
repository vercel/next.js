import path from 'path'
import crypto from 'crypto'
import fs from 'fs/promises'
import { pathToFileURL } from 'url'
import * as Log from '../output/log'
import { isMiddlewareFilename } from '../utils'
import { RenderingMode } from '../rendering-mode'
import { interopDefault } from '../../lib/interop-default'
import type { RouteHas } from '../../lib/load-custom-routes'
import { recursiveReadDir } from '../../lib/recursive-readdir'
import { isDynamicRoute } from '../../shared/lib/router/utils'
import type { Revalidate } from '../../server/lib/cache-control'
import type { NextConfigComplete } from '../../server/config-shared'
import {
  createAppPageEntryLookup,
  normalizeAppPath,
  selectAppPageEntry,
} from '../../shared/lib/router/utils/app-paths'
import {
  APP_PATHS_MANIFEST,
  AdapterOutputType,
  type PHASE_TYPE,
} from '../../shared/lib/constants'
import { normalizePagePath } from '../../shared/lib/page-path/normalize-page-path'
import { normalizePathSep } from '../../shared/lib/page-path/normalize-path-sep'
import {
  convertRedirects,
  convertRewrites,
  convertHeaders,
} from 'next/dist/compiled/@vercel/routing-utils'

import type {
  MiddlewareManifest,
  EdgeFunctionDefinition,
} from '../webpack/plugins/middleware-plugin'

import type {
  RoutesManifest,
  PrerenderManifest,
  PrerenderManifestRoute,
  ManifestRewriteRoute,
  FunctionsConfigManifest,
  DynamicPrerenderManifestRoute,
  ManifestHeaderRoute,
} from '..'

import {
  CACHE_ONE_YEAR_SECONDS,
  HTML_CONTENT_TYPE_HEADER,
  JSON_CONTENT_TYPE_HEADER,
  NEXT_CACHE_IMPLICIT_TAG_ID,
  NEXT_CACHE_TAGS_HEADER,
  NEXT_QUERY_PARAM_PREFIX,
  NEXT_RESUME_HEADER,
} from '../../lib/constants'

import { normalizeLocalePath } from '../../shared/lib/i18n/normalize-locale-path'
import { getStaticMetadataPrerenderPathname } from '../../lib/metadata/get-metadata-route'
import { isStaticMetadataFile } from '../../lib/metadata/is-metadata-route'
import { addPathPrefix } from '../../shared/lib/router/utils/add-path-prefix'
import { getRedirectStatus, modifyRouteRegex } from '../../lib/redirect-status'
import { getNamedRouteRegex } from '../../shared/lib/router/utils/route-regex'
import { escapeStringRegexp } from '../../shared/lib/escape-regexp'
import { sortSortableRoutes } from '../../shared/lib/router/utils/sortable-routes'
import { defaultOverrides } from '../../server/require-hook'
import { generateRoutesManifest } from '../generate-routes-manifest'
import { collectFallbackShellRuns } from './fallback-shell-runs'
import { Bundler } from '../../lib/bundler'
import { resolveCacheHandlerPathToFilesystem } from '../../lib/format-dynamic-import-path'
import { InvariantError } from '../../shared/lib/invariant-error'
import type { __ApiPreviewProps } from '../../server/api-utils'
import { mapNftFileEntries, type NftJson } from '../nft'
import {
  createAdapterSyntheticSymlinkDirectory,
  type SyntheticSymlinkManager,
} from './synthetic-symlinks'
import { getRouteCacheKey } from '../../server/lib/route-cache-key'
import { RouteKind } from '../../server/route-kind'
import { getRscPrerenderCompleteness } from '../../server/lib/prerender-rsc-completeness'
import { NEXT_PRELUDE_METADATA_HEADER } from '../../client/components/app-router-headers'
import { HTML_LIMITED_BOT_UA_RE_STRING } from '../../shared/lib/router/utils/is-bot'

interface SharedRouteFields {
  /**
   * id is the unique identifier of the output
   */
  id: string
  /**
   * filePath is the location on disk of the built entrypoint asset
   */
  filePath: string
  /**
   * pathname is the URL pathname the asset should be served at
   */
  pathname: string

  /**
   * sourcePage identifies the original app/page source, or a root proxy source.
   */
  sourcePage: string

  /**
   * runtime is which runtime the entrypoint is built for
   */
  runtime: 'nodejs' | 'edge' | 'go'

  /**
   * assets are all necessary traced assets that could be
   * loaded by the output to handle a request e.g. traced
   * node_modules or necessary manifests for Next.js.
   * The key is the relative path from the repo root
   */
  assets: Record<string, string>

  /**
   * Hashes of the contents of each `assets` entry (not including the output path!)
   */
  assetsHashes: Record<string, string>

  /**
   * wasmAssets are bundled wasm files. The key is the (opaque) name of asset
   */
  wasmAssets?: Record<string, string>

  /**
   * edgeRuntime contains canonical entry metadata for invoking
   * this output in an edge runtime.
   */
  edgeRuntime?: {
    /**
     * modulePath is the canonical module path that registers this
     * output in the edge runtime.
     */
    modulePath: string
    /**
     * entryKey is the canonical key used for the global edge entry registry.
     */
    entryKey: string
    /**
     * handlerExport is the export name to invoke on the edge entry.
     */
    handlerExport: string
  }

  /**
   * config related to the route
   */
  config: {
    /**
     * maxDuration is a segment config to signal the max
     * execution duration a route should be allowed before
     * it's timed out
     */
    maxDuration?: number
    /**
     * preferredRegion is a segment config to signal deployment
     * region preferences to the provider being used
     */
    preferredRegion?: string | string[]

    /**
     * env is the environment variables to expose, this is only
     * populated for edge runtime currently
     */
    env?: Record<string, string>
  }
}

/**
 * Classification metadata for a prerendered response. App Router HTML and
 * full-route RSC outputs have independent classifications. Pages Router data
 * and static segment-prefetch outputs omit these fields.
 */
type PrerenderClassification =
  | {
      /**
       * Which kind of canonical response this output represents.
       *
       * - `route`: a non-UI route, such as a Route Handler.
       * - `page`: a page whose URL has no missing prerenderable params.
       * - `shell`: the most specific reusable page shell for its URL class.
       * - `fallback`: a reusable page response that can be specialized by
       *   filling more prerenderable params.
       */
      routeType: 'route' | 'fallback' | 'shell' | 'page'

      /**
       * How complete the response is before any request-time work.
       *
       * - `empty`: no initial page response can be served.
       * - `initial`: an initial response can be served, but it is not the
       *   completed page UI.
       * - `complete`: the response is complete. This can still describe a
       *   zero-byte response body, such as a 204 Route Handler response.
       */
      response: 'empty' | 'initial' | 'complete'

      /**
       * The request-time compute mode for serving this output.
       *
       * - `blocking`: wait for a usable prerender before serving the response.
       * - `dynamic`: request-time rendering produces the first response bytes.
       * - `resuming`: initial content is served while postponed work resumes.
       * - `static`: generated output needs no per-request server rendering.
       *
       * A blocking output requires generation or revalidation when no usable
       * cached prerender exists. The result can still be partial. A dynamic
       * render can reuse cached postponed state and stream without waiting for
       * a separate prerender first.
       */
      compute: 'blocking' | 'dynamic' | 'resuming' | 'static'

      /**
       * The byte size of the prerendered HTML shell. Only the HTML output
       * exposes this; sibling RSC/data/segment outputs omit it.
       */
      htmlSize?: number
    }
  | {
      routeType?: never
      response?: never
      compute?: never
      htmlSize?: never
    }

// App paths sharing a pathname collapse into one Adapter output. Put the
// canonical entry first because later paths only merge assets into that output.
function orderAppPageKeysByEntry(appPageKeys: readonly string[]): string[] {
  const appPathsByPathname = new Map<string, string[]>()

  for (const page of appPageKeys) {
    const pathname = normalizeAppPath(page)
    const appPaths = appPathsByPathname.get(pathname)

    if (appPaths) {
      appPaths.push(page)
    } else {
      appPathsByPathname.set(pathname, [page])
    }
  }

  const orderedAppPageKeys: string[] = []
  for (const [pathname, appPaths] of appPathsByPathname) {
    const entryPage = selectAppPageEntry(pathname, appPaths)
    orderedAppPageKeys.push(entryPage)

    for (const appPath of appPaths) {
      if (appPath !== entryPage) {
        orderedAppPageKeys.push(appPath)
      }
    }
  }

  return orderedAppPageKeys
}

export type PrerenderBypassCondition =
  | RouteHas
  | {
      type: 'method'
      value: string
    }

export interface AdapterOutput {
  /**
   * `PAGES` represents all the React pages that are under `pages/`.
   */
  PAGES: SharedRouteFields & {
    type: AdapterOutputType.PAGES
  }

  /**
   * `PAGES_API` represents all the API routes under `pages/api/`.
   */
  PAGES_API: SharedRouteFields & {
    type: AdapterOutputType.PAGES_API
  }
  /**
   * `APP_PAGE` represents all the React pages that are under `app/` with the
   * filename of `page.{j,t}s{,x}`.
   */
  APP_PAGE: SharedRouteFields & {
    type: AdapterOutputType.APP_PAGE
  }

  /**
   * `APP_ROUTE` represents all the API routes and metadata routes that are under `app/` with the
   * filename of `route.{j,t}s{,x}` or experimental `route.go`.
   */
  APP_ROUTE: SharedRouteFields & {
    type: AdapterOutputType.APP_ROUTE
  }

  /**
   * `PRERENDER` represents an ISR enabled route that might
   * have a seeded cache entry or fallback generated during build
   */
  PRERENDER: {
    id: string
    pathname: string
    type: AdapterOutputType.PRERENDER

    /**
     * For prerenders the parent output is the originating
     * page that the prerender is created from
     */
    parentOutputId: string

    /**
     * groupId is the identifier for a group of prerenders that should be
     * revalidated together
     */
    groupId: number

    /**
     * route is the source route matcher this prerender belongs to, aligned
     * with the route on the filesystem — it keeps dynamic segments (e.g.
     * `/blog/[slug]` for the prerendered path `/blog/first`).
     */
    route: string

    pprChain?: {
      headers: Record<string, string>
    }

    /**
     * parentFallbackMode signals whether additional routes can be generated
     * e.g. fallback: false or 'blocking' in getStaticPaths in pages router
     */
    parentFallbackMode?: DynamicPrerenderManifestRoute['fallback']

    /**
     * fallback is initial cache data generated during build for a prerender
     */
    fallback?: {
      /**
       * path to the fallback file can be HTML/JSON/RSC,
       */
      filePath: string | undefined
      /**
       * initialStatus is the status code that should be applied
       * when serving the fallback
       */
      initialStatus?: number
      /**
       * initialHeaders are the headers that should be sent when
       * serving the fallback
       */
      initialHeaders?: Record<string, string | string[]>
      /**
       * initial expiration is how long until the fallback entry
       * is considered expired and no longer valid to serve
       */
      initialExpiration?: number
      /**
       * initial revalidate is how long until the fallback is
       * considered stale and should be revalidated
       */
      initialRevalidate?: Revalidate

      /**
       * postponedState is the PPR state when it postponed and is used for resuming
       */
      postponedState: string | undefined
    }

    /**
     * config related to the route
     */
    config: {
      /**
       * allowQuery is the allowed query values to be passed
       * to an ISR function and what should be considered for the cacheKey
       * e.g. for /blog/[slug], "slug" is the only allowQuery
       */
      allowQuery?: string[]
      /**
       * allowHeader is the allowed headers to be passed to an
       * ISR function to prevent accidentally poisoning the cache
       * from leaking additional information that can impact the render
       */
      allowHeader?: string[]
      /**
       * bypass for is a list of has conditions the cache
       * should be bypassed and invoked directly e.g. action header
       */
      bypassFor?: PrerenderBypassCondition[]
      /**
       * renderingMode signals PPR or not for a prerender
       */
      renderingMode?: RenderingMode
      /**
       * partialFallback signals this prerender serves a partial fallback shell
       * and should be upgraded to a full route in the background.
       */
      partialFallback?: boolean

      /**
       * bypassToken is the generated token that signals a prerender cache
       * should be bypassed
       */
      bypassToken?: string
    }
  } & PrerenderClassification

  /**
   * `STATIC_FILE` represents a static file (ie /_next/static) or a purely
   * static HTML asset e.g. an automatically statically optimized page
   * that does not use ISR
   */
  STATIC_FILE: {
    /**
     * Unique identifier for this static file output
     */
    id: string
    /**
     * Absolute filesystem path to the built file
     */
    filePath: string
    /**
     * The routable URL pathname for this static file
     */
    pathname: string
    type: AdapterOutputType.STATIC_FILE
    /**
     * If this static file is immutable (because its filename contains a content hash), then this
     * field contains the untruncated content hash.
     */
    immutableHash: string | undefined
  }

  /**
   * `MIDDLEWARE` represents the middleware output if present
   */
  MIDDLEWARE: SharedRouteFields & {
    type: AdapterOutputType.MIDDLEWARE
    /**
     * config related to the route
     */
    config: SharedRouteFields['config'] & {
      /**
       * matchers are the configured matchers for middleware
       */
      matchers?: Array<{
        source: string
        sourceRegex: string
        has: RouteHas[] | undefined
        missing: RouteHas[] | undefined
      }>
    }
  }
}

export interface AdapterOutputs {
  pages: Array<AdapterOutput['PAGES']>
  middleware?: AdapterOutput['MIDDLEWARE']
  appPages: Array<AdapterOutput['APP_PAGE']>
  pagesApi: Array<AdapterOutput['PAGES_API']>
  appRoutes: Array<AdapterOutput['APP_ROUTE']>
  prerenders: Array<AdapterOutput['PRERENDER']>
  staticFiles: Array<AdapterOutput['STATIC_FILE']>
}

// Time-based or explicit tag-based revalidation requires a runtime route,
// even when the initial response can be served without compute.
function hasRevalidation(prerender: PrerenderManifestRoute): boolean {
  if (prerender.initialRevalidateSeconds !== false) {
    return true
  }

  const tags =
    prerender.initialHeaders?.[NEXT_CACHE_TAGS_HEADER]?.split(',') ?? []
  return tags.some((tag) => tag && !tag.startsWith(NEXT_CACHE_IMPLICIT_TAG_ID))
}

function getPrerenderClassification(
  route: string,
  routeType: PrerenderManifestRoute['routeType'],
  response: PrerenderManifestRoute['response'],
  compute: PrerenderManifestRoute['compute'],
  htmlSize: PrerenderManifestRoute['htmlSize']
): PrerenderClassification {
  if (
    routeType === undefined &&
    response === undefined &&
    compute === undefined &&
    htmlSize === undefined
  ) {
    return {}
  }

  if (
    routeType === undefined ||
    response === undefined ||
    compute === undefined
  ) {
    throw new InvariantError(
      `Expected complete prerender classification for route "${route}"`
    )
  }

  return {
    routeType,
    response,
    compute,
    ...(typeof htmlSize === 'number' && { htmlSize }),
  }
}

function getRscPrerenderClassification(
  route: PrerenderManifestRoute | DynamicPrerenderManifestRoute | undefined
): PrerenderClassification {
  if (
    route === undefined ||
    route.routeType === undefined ||
    route.routeType === 'route' ||
    route.compute === undefined
  ) {
    return {}
  }

  const response = getRscPrerenderCompleteness(route)
  if (response === undefined) {
    return {}
  }

  const compute =
    response === 'complete' || route._isEnsureStaticPage
      ? 'static'
      : route.compute === 'blocking'
        ? 'blocking'
        : 'dynamic'

  return {
    routeType: route.routeType,
    response,
    compute,
  }
}

type RewriteItem = {
  source: string
  sourceRegex: string
  destination: string
  has: RouteHas[] | undefined
  missing: RouteHas[] | undefined
}

type DynamicRouteItem = {
  source: string
  sourceRegex: string
  destination: string
  has: RouteHas[] | undefined
  missing: RouteHas[] | undefined
}

type Route = {
  // regex as string can have named or un-named matches
  source?: string
  sourceRegex: string
  // destination can have matches to replace in destination
  // keyed by $1 for un-named and $name for named
  destination?: string
  headers?: Record<string, string>
  has?: RouteHas[]
  missing?: RouteHas[]
  status?: number
  priority?: boolean
}

export interface NextAdapterCapabilities {
  /**
   * The deployment target honors the configured `htmlLimitedBots` pattern when
   * serving prerendered pages. Matching user agents receive complete metadata
   * in the initial HTML `<head>`.
   */
  supportsHtmlLimitedBotPrerenders?: boolean
  /**
   * The deployment target supports HTTP method conditions in prerender cache
   * bypass rules.
   */
  supportsPrerenderMethodBypass?: boolean
}

export interface NextAdapter {
  name: string
  /**
   * Returns deployment capabilities before Next.js creates adapter outputs.
   * Omitted capabilities preserve the existing output behavior.
   */
  getCapabilities?: (ctx: {
    /**
     * The resolved configuration, with modifyConfig applied.
     */
    config: NextConfigComplete
  }) => NextAdapterCapabilities
  /**
   * modifyConfig is called for any CLI command that loads the next.config
   * to only apply for specific commands the "phase" should be used
   * @param config
   * @param ctx
   * @returns
   */
  modifyConfig?: (
    config: NextConfigComplete,
    ctx: {
      phase: PHASE_TYPE
      /**
       * nextVersion is the current version of Next.js being used
       */
      nextVersion: string
      /**
       * projectDir is the absolute directory the Next.js application is in
       */
      projectDir: string
    }
  ) => Promise<NextConfigComplete> | NextConfigComplete
  onBuildComplete?: (ctx: {
    routing: {
      beforeMiddleware: Array<Route>
      /**
       * middlewareMatchers are the middleware matcher definitions emitted by
       * Next.js for this build and can be used to decide whether middleware
       * should be invoked for a given request.
       */
      middlewareMatchers: Array<Route>
      beforeFiles: Array<Route>
      afterFiles: Array<Route>
      dynamicRoutes: Array<Route>
      onMatch: Array<Route>
      fallback: Array<Route>
      /**
       * shouldNormalizeNextData indicates whether Next.js data URLs
       * (e.g., /_next/data/BUILD_ID/page.json) should be normalized
       * during route resolution. This is true when middleware is present
       * and there are pages router items to resolve.
       */
      shouldNormalizeNextData: boolean
      rsc: RoutesManifest['rsc']
    }
    outputs: AdapterOutputs
    /**
     * projectDir is the absolute directory the Next.js application is in
     */
    projectDir: string
    /**
     * repoRoot is the absolute path of the detected root of the repo
     */
    repoRoot: string
    /**
     * distDir is the absolute path to the dist directory
     */
    distDir: string
    /**
     * config is the loaded next.config (has modifyConfig applied)
     */
    config: NextConfigComplete
    /**
     * nextVersion is the current version of Next.js being used
     */
    nextVersion: string
    /**
     * buildId is the current unique ID for the build, this can be
     * influenced by NextConfig.generateBuildId
     */
    buildId: string
  }) => Promise<void> | void
}

function normalizePathnames(
  config: NextConfigComplete,
  outputs: AdapterOutputs
) {
  // normalize pathname field with basePath
  if (config.basePath) {
    for (const output of [
      ...outputs.pages,
      ...outputs.pagesApi,
      ...outputs.appPages,
      ...outputs.appRoutes,
      ...outputs.prerenders,
      ...outputs.staticFiles,
    ]) {
      output.pathname =
        addPathPrefix(output.pathname, config.basePath).replace(/\/$/, '') ||
        '/'
    }
  }
}

function isActionHeaderBypass(condition: RouteHas) {
  return (
    condition.type === 'header' &&
    condition.key.toLowerCase() === 'next-action' &&
    condition.value === undefined
  )
}

function isMultipartBypass(condition: RouteHas) {
  return (
    condition.type === 'header' &&
    condition.key.toLowerCase() === 'content-type' &&
    condition.value === 'multipart/form-data;.*'
  )
}

function getRscHeaders(
  initialHeaders: Record<string, string | string[]> | undefined
) {
  const headers = { ...initialHeaders }
  delete headers[NEXT_PRELUDE_METADATA_HEADER]
  return headers
}

export async function handleBuildComplete({
  dir,
  config,
  appType,
  buildId,
  configOutDir,
  distDir,
  pageKeys,
  bundler,
  repoRoot,
  outputFileTracingRoot,
  adapterPath,
  appPageKeys,
  staticPages,
  nextVersion,
  hasStatic404,
  hasStatic500,
  previewProps,
  routesManifest,
  serverPropsPages,
  prerenderManifest,
  middlewareManifest,
  requiredServerFiles,
  hasInstrumentationHook,
  functionsConfigManifest,
}: {
  /** The folder containing the next.config.js file */
  dir: string
  appType: 'app' | 'pages' | 'hybrid'
  /** The .next folder */
  distDir: string
  buildId: string
  configOutDir: string
  adapterPath: string
  /** The repository root. The base for relative output paths. */
  repoRoot: string
  /** A normalized version of config.outputFileTracingRoot  */
  outputFileTracingRoot: string
  nextVersion: string
  hasStatic404: boolean
  hasStatic500: boolean
  previewProps: __ApiPreviewProps
  bundler: Bundler
  staticPages: Set<string>
  config: NextConfigComplete
  pageKeys: readonly string[]
  serverPropsPages: Set<string>
  requiredServerFiles: string[]
  routesManifest: RoutesManifest
  hasInstrumentationHook: boolean
  prerenderManifest: PrerenderManifest
  middlewareManifest: MiddlewareManifest
  appPageKeys?: readonly string[] | undefined
  functionsConfigManifest: FunctionsConfigManifest
}) {
  const adapterMod = interopDefault(
    await import(pathToFileURL(require.resolve(adapterPath)).href)
  ) as NextAdapter

  if (typeof adapterMod.onBuildComplete === 'function') {
    const capabilities = adapterMod.getCapabilities?.({ config })
    const htmlLimitedBotsPattern = `.*(?:${
      config.htmlLimitedBots || HTML_LIMITED_BOT_UA_RE_STRING
    }).*`
    const getPrerenderBypassFor = (
      bypassFor: RouteHas[] | undefined
    ): PrerenderBypassCondition[] | undefined => {
      if (
        !bypassFor ||
        (!capabilities?.supportsHtmlLimitedBotPrerenders &&
          !capabilities?.supportsPrerenderMethodBypass)
      ) {
        return bypassFor
      }

      const useMethodBypass =
        capabilities.supportsPrerenderMethodBypass === true &&
        bypassFor.some(isActionHeaderBypass) &&
        bypassFor.some(isMultipartBypass)
      const conditions = bypassFor.filter((condition) => {
        if (
          capabilities.supportsHtmlLimitedBotPrerenders === true &&
          condition.type === 'header' &&
          condition.key.toLowerCase() === 'user-agent' &&
          condition.value === htmlLimitedBotsPattern
        ) {
          return false
        }
        return (
          !useMethodBypass ||
          (!isActionHeaderBypass(condition) && !isMultipartBypass(condition))
        )
      })

      return useMethodBypass
        ? [{ type: 'method', value: 'POST' }, ...conditions]
        : conditions
    }

    const syntheticSymlinks = createAdapterSyntheticSymlinkDirectory(distDir)
    const outputs: AdapterOutputs = {
      pages: [],
      pagesApi: [],
      appPages: [],
      appRoutes: [],
      prerenders: [],
      staticFiles: [],
    }

    const clientHashes: Record<string, string> | undefined =
      bundler === Bundler.Turbopack && config.supportsImmutableAssets
        ? JSON.parse(
            await fs.readFile(
              path.join(distDir, 'immutable-static-hashes.json'),
              'utf8'
            )
          )
        : undefined

    if (config.output === 'export') {
      // collect export assets and provide as static files
      const exportFiles = await recursiveReadDir(configOutDir)

      for (const file of exportFiles) {
        let pathname = (
          file.endsWith('.html') ? file.replace(/\.html$/, '') : file
        ).replace(/\\/g, '/')

        pathname = pathname.startsWith('/') ? pathname : `/${pathname}`

        const immutableId = normalizePathSep(file).replace(/^\/?_next\//, '')
        outputs.staticFiles.push({
          id: file,
          pathname,
          filePath: path.join(configOutDir, file),
          type: AdapterOutputType.STATIC_FILE,
          immutableHash: clientHashes?.[immutableId],
        } satisfies AdapterOutput['STATIC_FILE'])
      }
    } else {
      const staticFiles = await recursiveReadDir(path.join(distDir, 'static'))

      for (const file of staticFiles) {
        const pathname = path.posix.join('/_next/static', file)
        const filePath = path.join(distDir, 'static', file)
        const id = path.join('static', file)
        outputs.staticFiles.push({
          type: AdapterOutputType.STATIC_FILE,
          id,
          pathname,
          filePath,
          immutableHash: clientHashes?.[id],
        })
      }

      const {
        sharedNodeAssets,
        sharedNodeAssetsHashes,
        pagesSharedNodeAssets,
        pagesSharedNodeAssetsHashes,
        appPagesSharedNodeAssets,
        appPagesSharedNodeAssetsHashes,
        routeSharedNodeAssets,
        routeSharedNodeAssetsHashes,
      } = await getSharedNodeAssets({
        distDir,
        requiredServerFiles,
        dir,
        repoRoot,
        outputFileTracingRoot,
        bundler,
        hasInstrumentationHook,
        config,
        syntheticSymlinks,
      })

      async function handleTraceFiles(
        entryFilePath: string,
        type: 'pages' | 'app' | 'proxy' | 'go-proxy'
      ) {
        const assets: Record<string, string> = {}
        const assetsHashes: Record<string, string> = {}
        const { entryHash } = await loadNFT(
          assets,
          assetsHashes,
          repoRoot,
          `${entryFilePath}.nft.json`,
          syntheticSymlinks,
          config.outputHashSalt || ''
        )
        // Go proxies only need their native trace, not Node.js bootstrap or
        // instrumentation files.
        if (type !== 'go-proxy') {
          Object.assign(
            assets,
            sharedNodeAssets,
            type !== 'proxy' ? routeSharedNodeAssets : {},
            type === 'pages' ? pagesSharedNodeAssets : {},
            type === 'app' ? appPagesSharedNodeAssets : {}
          )
          Object.assign(
            assetsHashes,
            sharedNodeAssetsHashes,
            type !== 'proxy' ? routeSharedNodeAssetsHashes : {},
            type === 'pages' ? pagesSharedNodeAssetsHashes : {},
            type === 'app' ? appPagesSharedNodeAssetsHashes : {}
          )
        }
        if (entryHash) {
          assetsHashes[path.relative(repoRoot, entryFilePath)] = entryHash
        }
        return { assets, assetsHashes, entryHash }
      }

      async function handleEdgeFunction(
        page: EdgeFunctionDefinition,
        isMiddleware: boolean = false
      ) {
        let type: AdapterOutputType = AdapterOutputType.PAGES
        const isAppPrefix = page.name.startsWith('app/')
        const isAppPage = isAppPrefix && page.name.endsWith('/page')
        const isAppRoute = isAppPrefix && page.name.endsWith('/route')
        let currentOutputs: Array<
          | AdapterOutput['PAGES']
          | AdapterOutput['PAGES_API']
          | AdapterOutput['APP_PAGE']
          | AdapterOutput['APP_ROUTE']
        > = outputs.pages

        if (isMiddleware) {
          type = AdapterOutputType.MIDDLEWARE
        } else if (isAppPage) {
          currentOutputs = outputs.appPages
          type = AdapterOutputType.APP_PAGE
        } else if (isAppRoute) {
          currentOutputs = outputs.appRoutes
          type = AdapterOutputType.APP_ROUTE
        } else if (page.page.startsWith('/api')) {
          currentOutputs = outputs.pagesApi
          type = AdapterOutputType.PAGES_API
        }

        const route = page.page.replace(/^(app|pages)\//, '')
        const pathname = isAppPrefix
          ? normalizeAppPath(route)
          : route === '/index'
            ? '/'
            : route.replace(/\/index$/, '')
        const functionConfig = functionsConfigManifest.functions[pathname] || {}
        const edgeEntrypointRelativePath = page.entrypoint
        const edgeEntrypointPath = path.join(
          distDir,
          edgeEntrypointRelativePath
        )

        const output: Omit<AdapterOutput[typeof type], 'type' | 'runtime'> & {
          type: any
          runtime: 'edge'
        } = {
          type,
          id: page.name,
          runtime: 'edge',
          sourcePage: route,
          pathname,
          filePath: edgeEntrypointPath,
          edgeRuntime: {
            modulePath: edgeEntrypointPath,
            entryKey: `middleware_${page.name}`,
            handlerExport: 'handler',
          },
          assets: {},
          assetsHashes: {},
          // Computing assetsHash for edge functions isn't implemented for now
          wasmAssets: {},
          config: {
            maxDuration: functionConfig.maxDuration,
            env: page.env,
            preferredRegion: page.regions,
          },
        }

        for (const file of page.files) {
          const originalPath = path.join(distDir, file)
          const fileOutputPath = path.relative(
            config.distDir,
            path.join(path.relative(repoRoot, distDir), file)
          )
          output.assets[fileOutputPath] = originalPath
        }
        for (const item of [...(page.assets || [])]) {
          output.assets[item.name] = path.join(distDir, item.filePath)
        }
        for (const item of page.wasm || []) {
          if (!output.wasmAssets) {
            output.wasmAssets = {}
          }
          output.wasmAssets[item.name] = path.join(distDir, item.filePath)
        }

        if (type === AdapterOutputType.MIDDLEWARE) {
          ;(output as AdapterOutput['MIDDLEWARE']).config.matchers =
            page.matchers.map((item) => {
              return {
                source: item.originalSource,
                sourceRegex: item.regexp,
                has: item.has,
                missing: [
                  ...(item.missing || []),
                  // always skip middleware for on-demand revalidate
                  {
                    type: 'header',
                    key: 'x-prerender-revalidate',
                    value: previewProps.previewModeId,
                  },
                ],
              }
            })
          output.pathname = '/_middleware'
          output.id = page.name
          outputs.middleware = output
        } else {
          currentOutputs.push(output)
        }

        if (
          !isAppPage &&
          type !== AdapterOutputType.MIDDLEWARE &&
          serverPropsPages.has(pathname)
        ) {
          const nextDataPath = path.posix.join(
            '/_next/data/',
            buildId,
            normalizePagePath(pathname) + '.json'
          )
          outputs.pages.push({
            ...output,
            pathname: nextDataPath,
          })
        }
      }

      const edgeFunctionHandlers: Promise<any>[] = []

      for (const middleware of Object.values(middlewareManifest.middleware)) {
        if (isMiddlewareFilename(middleware.name)) {
          edgeFunctionHandlers.push(handleEdgeFunction(middleware, true))
        }
      }

      for (const page of Object.values(middlewareManifest.functions)) {
        edgeFunctionHandlers.push(handleEdgeFunction(page))
      }
      const pagesDistDir = path.join(distDir, 'server', 'pages')
      const pageOutputMap: Record<
        string,
        AdapterOutput['PAGES'] | AdapterOutput['PAGES_API']
      > = {}

      const rscFallbackPath = path.join(distDir, 'server', 'rsc-fallback.json')

      const emittedStaticFilePathnames = new Set<string>()

      if (appPageKeys && appPageKeys.length > 0 && pageKeys.length > 0) {
        await fs.writeFile(rscFallbackPath, '{}')
      }

      for (const page of pageKeys) {
        if (page === '/_app' || page === '/_document') {
          continue
        }

        if (middlewareManifest.functions.hasOwnProperty(page)) {
          continue
        }

        const route = normalizePagePath(page)
        const pageFile = path.join(pagesDistDir, `${route}.js`)

        // if it's an auto static optimized page it's just
        // a static file
        if (staticPages.has(page)) {
          if (config.i18n) {
            for (const locale of config.i18n.locales || []) {
              const localePage =
                page === '/' ? `/${locale}` : addPathPrefix(page, `/${locale}`)

              const localeOutput = {
                id: localePage,
                pathname: localePage,
                type: AdapterOutputType.STATIC_FILE,
                filePath: path.join(
                  pagesDistDir,
                  `${normalizePagePath(localePage)}.html`
                ),
                immutableHash: undefined,
              } satisfies AdapterOutput['STATIC_FILE']

              outputs.staticFiles.push(localeOutput)
              emittedStaticFilePathnames.add(localeOutput.pathname)

              if (appPageKeys && appPageKeys.length > 0) {
                outputs.staticFiles.push({
                  id: `${localePage}.rsc`,
                  pathname: `${localePage}.rsc`,
                  type: AdapterOutputType.STATIC_FILE,
                  filePath: rscFallbackPath,
                  immutableHash: undefined,
                })
              }
            }
          } else {
            const staticOutput = {
              id: page,
              pathname: route,
              type: AdapterOutputType.STATIC_FILE,
              filePath: pageFile.replace(/\.js$/, '.html'),
              immutableHash: undefined,
            } satisfies AdapterOutput['STATIC_FILE']

            outputs.staticFiles.push(staticOutput)
            emittedStaticFilePathnames.add(staticOutput.pathname)

            if (appPageKeys && appPageKeys.length > 0) {
              outputs.staticFiles.push({
                id: `${page}.rsc`,
                pathname: `${route}.rsc`,
                type: AdapterOutputType.STATIC_FILE,
                filePath: rscFallbackPath,
                immutableHash: undefined,
              })
            }
          }
          if (page !== '/404') {
            // If it was a static file output don't create page output as well.
            // However, don't skip the 404 output to be able to add it to other Pages routes so that
            // they can render 404s at runtime.
            continue
          }
        }

        const { assets, assetsHashes } = await handleTraceFiles(
          pageFile,
          'pages'
        ).catch((err) => {
          if (err.code !== 'ENOENT' || (page !== '/404' && page !== '/500')) {
            Log.warn(`Failed to locate traced assets for ${pageFile}`, err)
          }
          return { assets: {}, assetsHashes: {} }
        })
        const functionConfig = functionsConfigManifest.functions[route] || {}
        let sourcePage = route.replace(/^\//, '')

        sourcePage = sourcePage === 'api' ? 'api/index' : sourcePage

        const output: AdapterOutput['PAGES'] | AdapterOutput['PAGES_API'] = {
          id: route,
          type: page.startsWith('/api')
            ? AdapterOutputType.PAGES_API
            : AdapterOutputType.PAGES,
          filePath: pageFile,
          pathname: route,
          sourcePage,
          assets,
          assetsHashes,
          runtime: 'nodejs',
          config: {
            maxDuration: functionConfig.maxDuration,
            preferredRegion: functionConfig.regions,
          },
        }
        pageOutputMap[page] = output

        if (output.type === AdapterOutputType.PAGES) {
          outputs.pages.push(output)

          // if page is get server side props we need to create
          // the _next/data output as well
          if (serverPropsPages.has(page)) {
            const dataPathname = path.posix.join(
              '/_next/data',
              buildId,
              normalizePagePath(page) + '.json'
            )
            outputs.pages.push({
              ...output,
              pathname: dataPathname,
              id: dataPathname,
            })

            if (appPageKeys && appPageKeys.length > 0) {
              const rscPage = `${page === '/' ? '/index' : page}.rsc`
              outputs.staticFiles.push({
                id: rscPage,
                pathname: rscPage,
                type: AdapterOutputType.STATIC_FILE,
                filePath: rscFallbackPath,
                immutableHash: undefined,
              })
            }
          }

          for (const locale of config.i18n?.locales || []) {
            const localePage =
              page === '/' ? `/${locale}` : addPathPrefix(page, `/${locale}`)

            outputs.pages.push({
              ...output,
              id: localePage,
              pathname: localePage,
            })

            if (serverPropsPages.has(page)) {
              const dataPathname = path.posix.join(
                '/_next/data',
                buildId,
                localePage + '.json'
              )
              outputs.pages.push({
                ...output,
                pathname: dataPathname,
                id: dataPathname,
              })
              if (appPageKeys && appPageKeys.length > 0) {
                outputs.staticFiles.push({
                  id: `${localePage}.rsc`,
                  pathname: `${localePage}.rsc`,
                  type: AdapterOutputType.STATIC_FILE,
                  filePath: rscFallbackPath,
                  immutableHash: undefined,
                })
              }
            }
          }
        } else {
          outputs.pagesApi.push(output)
        }
      }

      const middlewareConfig = functionsConfigManifest.functions['/_middleware']
      if (middlewareConfig) {
        const isGoProxy = middlewareConfig.runtime === 'go'
        const middlewareFile = path.join(
          distDir,
          'server',
          isGoProxy ? middlewareConfig.nativeEntry : 'middleware.js'
        )
        const { assets, assetsHashes } = await handleTraceFiles(
          middlewareFile,
          isGoProxy ? 'go-proxy' : 'proxy'
        )
        let filePath = middlewareFile
        let sourcePage = 'middleware'
        if (isGoProxy) {
          const descriptor = JSON.parse(
            await fs.readFile(middlewareFile, 'utf8')
          )
          if (
            typeof descriptor.executable !== 'string' ||
            path.isAbsolute(descriptor.executable) ||
            !['proxy.go', 'src/proxy.go'].includes(descriptor.source)
          ) {
            throw new InvariantError('Invalid native Go proxy descriptor')
          }
          const serverDir = path.join(distDir, 'server')
          filePath = path.resolve(serverDir, descriptor.executable)
          const relativePath = path.relative(serverDir, filePath)
          if (
            !relativePath ||
            relativePath === '..' ||
            relativePath.startsWith(`..${path.sep}`) ||
            path.isAbsolute(relativePath)
          ) {
            throw new InvariantError(
              'Native proxy executable is outside server output'
            )
          }
          for (const destination in assets) {
            if (assets[destination] === filePath) delete assets[destination]
          }
          sourcePage = '/' + descriptor.source.slice(0, -3)
        }

        outputs.middleware = {
          pathname: '/_middleware',
          id: '/_middleware',
          sourcePage,
          assets,
          assetsHashes,
          type: AdapterOutputType.MIDDLEWARE,
          runtime: isGoProxy ? 'go' : 'nodejs',
          filePath,
          config: {
            matchers:
              middlewareConfig.matchers?.map((item) => {
                return {
                  source: item.originalSource,
                  sourceRegex: item.regexp,
                  has: item.has,
                  missing: [
                    ...(item.missing || []),
                    // always skip middleware for on-demand revalidate
                    {
                      type: 'header',
                      key: 'x-prerender-revalidate',
                      value: previewProps.previewModeId,
                    },
                  ],
                }
              }) || [],
          },
        } satisfies AdapterOutput['MIDDLEWARE']
      }
      const appOutputMap: Record<
        string,
        AdapterOutput['APP_PAGE'] | AdapterOutput['APP_ROUTE']
      > = {}
      const appDistDir = path.join(distDir, 'server', 'app')
      const serverDistDir = path.join(distDir, 'server')
      const appPathsManifest: Record<string, string> =
        config.experimental.goRoutes && appPageKeys?.length
          ? JSON.parse(
              await fs.readFile(
                path.join(serverDistDir, APP_PATHS_MANIFEST),
                'utf8'
              )
            )
          : {}

      // Decide which metadata prerenders can become static files once, so
      // omitting their runtime routes agrees with emitting their responses.
      const staticMetadataPrerenders = new Set(
        Object.keys(prerenderManifest.routes).filter(
          (pathname) =>
            isStaticMetadataFile(pathname) &&
            !hasRevalidation(prerenderManifest.routes[pathname])
        )
      )

      if (appPageKeys) {
        // Adapter builds compile every Go route into one executable that the
        // adapter invokes with the selected output id on each request, never by
        // path. Every Go APP_ROUTE output shares its filePath,
        // and its traced assets are merged so each output lists the same ones.
        const goRouteOutputs: AdapterOutput['APP_ROUTE'][] = []
        let goRouteExecutable:
          | {
              filePath: string
              assets: Record<string, string>
              assetsHashes: Record<string, string>
            }
          | undefined
        for (const page of orderAppPageKeysByEntry(appPageKeys)) {
          if (middlewareManifest.functions.hasOwnProperty(page)) {
            continue
          }
          const normalizedPage = normalizeAppPath(page)

          // Metadata that remains a prerender needs its backing runtime route.
          const staticMetadataPrerenderPathname =
            getStaticMetadataPrerenderPathname(normalizedPage) ?? normalizedPage
          const isEmittedAsStaticFile =
            staticMetadataPrerenders.has(staticMetadataPrerenderPathname) ||
            config.i18n?.locales?.some((locale) => {
              const localePathname = path.posix.join(
                '/',
                locale,
                staticMetadataPrerenderPathname.slice(1)
              )
              return staticMetadataPrerenders.has(localePathname)
            })

          if (isEmittedAsStaticFile) {
            continue
          }
          const nativeEntry = appPathsManifest[page]
          if (nativeEntry?.endsWith('.native.json')) {
            if (!page.endsWith('/route') || appOutputMap[normalizedPage]) {
              throw new InvariantError(
                `Unexpected native App Router entry for ${page}`
              )
            }
            const descriptorPath = path.resolve(serverDistDir, nativeEntry)
            const descriptorRelativePath = path.relative(
              serverDistDir,
              descriptorPath
            )
            if (
              path.isAbsolute(descriptorRelativePath) ||
              descriptorRelativePath === '..' ||
              descriptorRelativePath.startsWith(`..${path.sep}`)
            ) {
              throw new InvariantError(
                'Native route descriptor is outside server output'
              )
            }
            const descriptor = JSON.parse(
              await fs.readFile(descriptorPath, 'utf8')
            ) as { executable: string; route: string }
            if (
              typeof descriptor?.executable !== 'string' ||
              path.isAbsolute(descriptor.executable)
            ) {
              throw new InvariantError(
                `Invalid native route descriptor for ${page}`
              )
            }
            // The shared executable selects a handler by the route ID that
            // the compiler wrote into the descriptor. It must be the output ID
            // that adapters send, or the route could never be selected.
            if (descriptor.route !== normalizedPage) {
              throw new InvariantError(
                `Native route ${page} has route ID ${JSON.stringify(descriptor.route)}, expected ${JSON.stringify(normalizedPage)}`
              )
            }
            const executablePath = path.resolve(
              serverDistDir,
              descriptor.executable
            )
            const executableRelativePath = path.relative(
              serverDistDir,
              executablePath
            )
            if (
              !executableRelativePath ||
              path.isAbsolute(executableRelativePath) ||
              executableRelativePath === '..' ||
              executableRelativePath.startsWith(`..${path.sep}`)
            ) {
              throw new InvariantError(
                'Native route executable is outside server output'
              )
            }
            const salt = config.outputHashSalt || ''
            if (!goRouteExecutable) {
              goRouteExecutable = {
                filePath: executablePath,
                assets: {},
                assetsHashes: {
                  // Like a Node trace's entryHash, expose the entrypoint content
                  // hash without copying that same executable into assets.
                  [normalizePathSep(path.relative(repoRoot, executablePath))]:
                    await hashFile(salt, executablePath),
                },
              }
            } else if (goRouteExecutable.filePath !== executablePath) {
              throw new InvariantError(
                `Go routes must share one executable, but ${page} uses ${executableRelativePath}`
              )
            }
            const tracedAssets: Record<string, string> = {}
            const tracedHashes: Record<string, string> = {}
            await loadNFT(
              tracedAssets,
              tracedHashes,
              repoRoot,
              `${descriptorPath}.nft.json`,
              syntheticSymlinks,
              salt
            )
            const { assets, assetsHashes } = goRouteExecutable
            for (const [destination, source] of Object.entries(tracedAssets)) {
              // The binary is the entrypoint, not an additional dependency.
              // Adapters package filePath separately from assets.
              if (source === executablePath) continue
              const outputPath = normalizePathSep(destination)
              if (assets[outputPath] !== undefined) continue
              assets[outputPath] = source
              assetsHashes[outputPath] =
                tracedHashes[destination] ?? (await hashFile(salt, source))
            }
            const functionConfig =
              functionsConfigManifest.functions[normalizedPage] || {}
            const output: AdapterOutput['APP_ROUTE'] = {
              type: AdapterOutputType.APP_ROUTE,
              runtime: 'go',
              pathname: normalizedPage,
              id: normalizedPage,
              sourcePage: page,
              filePath: executablePath,
              assets,
              assetsHashes,
              config: {
                maxDuration: functionConfig.maxDuration,
                preferredRegion: functionConfig.regions,
              },
            }
            appOutputMap[normalizedPage] = output
            outputs.appRoutes.push(output)
            goRouteOutputs.push(output)
            continue
          }
          const pageFile = path.join(appDistDir, `${page}.js`)
          let { assets, assetsHashes } = await handleTraceFiles(
            pageFile,
            'app'
          ).catch((err) => {
            Log.warn(`Failed to copy traced files for ${pageFile}`, err)
            return { assets: {}, assetsHashes: {} }
          })

          // If this is a parallel route we just need to merge
          // the assets as they share the same pathname
          const existingOutput = appOutputMap[normalizedPage]
          if (existingOutput) {
            Object.assign(existingOutput.assets, assets)
            Object.assign(existingOutput.assetsHashes, assetsHashes)
            await pushAsset(
              existingOutput.assets,
              existingOutput.assetsHashes,
              path.relative(repoRoot, pageFile),
              pageFile,
              bundler,
              config.outputHashSalt || ''
            )
            continue
          }

          const functionConfig =
            functionsConfigManifest.functions[normalizedPage] || {}

          const output: AdapterOutput['APP_PAGE'] | AdapterOutput['APP_ROUTE'] =
            {
              pathname: normalizedPage,
              id: normalizedPage,
              sourcePage: page,
              assets,
              assetsHashes,
              type: page.endsWith('/route')
                ? AdapterOutputType.APP_ROUTE
                : AdapterOutputType.APP_PAGE,
              runtime: 'nodejs',
              filePath: pageFile,
              config: {
                maxDuration: functionConfig.maxDuration,
                preferredRegion: functionConfig.regions,
              },
            }
          appOutputMap[normalizedPage] = output

          if (output.type === AdapterOutputType.APP_PAGE) {
            outputs.appPages.push(output)
          } else {
            outputs.appRoutes.push(output)
          }
        }
        // Give each output its own copy of the complete shared asset list.
        const sharedGoRoute = goRouteExecutable
        if (sharedGoRoute) {
          for (const output of goRouteOutputs) {
            output.assets = { ...sharedGoRoute.assets }
            output.assetsHashes = { ...sharedGoRoute.assetsHashes }
          }
        }
      }

      const getParentOutput = (
        srcRoute: string,
        childRoute: string,
        allowMissing?: boolean
      ) => {
        const normalizedSrcRoute = normalizeLocalePath(
          srcRoute,
          config.i18n?.locales || []
        ).pathname
        const parentOutput =
          pageOutputMap[normalizedSrcRoute] || appOutputMap[normalizedSrcRoute]

        if (!parentOutput && !allowMissing) {
          console.error({
            appOutputs: Object.keys(appOutputMap),
            pageOutputs: Object.keys(pageOutputMap),
          })
          throw new Error(
            `Invariant: failed to find source route ${srcRoute} for prerender ${childRoute}`
          )
        }
        return parentOutput
      }

      const sourcesWithOpenFallbacks = new Set<string>()
      for (const [pathname, route] of Object.entries(
        prerenderManifest.dynamicRoutes
      )) {
        if (route.fallback !== false) {
          sourcesWithOpenFallbacks.add(route.fallbackSourceRoute ?? pathname)
        }
      }

      const {
        prefetchSegmentDirSuffix,
        prefetchSegmentSuffix,
        varyHeader,
        didPostponeHeader,
        contentTypeHeader: rscContentTypeHeader,
      } = routesManifest.rsc

      // Normalize every app page key once, rather than once per prerendered
      // route, so matching routes to their entries stays linear.
      const selectAppSourcePage = createAppPageEntryLookup(appPageKeys ?? [])
      const getPrerenderFilePath = (
        route: string,
        isAppPage: boolean,
        extension: string
      ) => {
        if (config.output !== 'export') {
          route = path.posix.join('/', route)
          const pathname = isAppPage
            ? route
            : normalizeLocalePath(route, config.i18n?.locales).pathname
          const prerender = prerenderManifest.routes[route]
          const dynamicPrerender = prerenderManifest.dynamicRoutes[pathname]

          // Auto-static Pages and generated error documents are not response
          // cache entries and retain their public filenames.
          if (!isAppPage && !prerender && !dynamicPrerender) {
            return path.join(
              pagesDistDir,
              `${normalizePagePath(route)}${extension}`
            )
          }

          const source =
            prerender?.srcRoute ??
            dynamicPrerender?.fallbackSourceRoute ??
            pathname
          let page = source
          let kind = RouteKind.PAGES
          if (isAppPage) {
            page = selectAppSourcePage(source)
            kind = page.endsWith('/route')
              ? RouteKind.APP_ROUTE
              : RouteKind.APP_PAGE
          }
          return path.join(
            distDir,
            'server',
            `${getRouteCacheKey(route, { kind, sourceRoute: page })}${extension}`
          )
        }

        return path.join(
          isAppPage ? appDistDir : pagesDistDir,
          `${normalizePagePath(route)}${extension}`
        )
      }

      const handleAppMeta = async (
        route: string,
        initialOutput: AdapterOutput['PRERENDER'],
        meta: AppRouteMeta,
        ctx: {
          htmlAllowQuery?: string[]
          dataAllowQuery?: string[]
        }
      ) => {
        if (meta.postponed && initialOutput.fallback) {
          initialOutput.fallback.postponedState = meta.postponed
        }

        if (meta?.segmentPaths) {
          const normalizedRoute = normalizePagePath(route)
          const segmentsDir = getPrerenderFilePath(
            route,
            true,
            prefetchSegmentDirSuffix
          )

          // If client param parsing is enabled, we follow the same logic as
          // the HTML allowQuery as it's already going to vary based on if
          // there's a static shell generated or if there's fallback root
          // params. If there are fallback root params, and we can serve a
          // fallback, then we should follow the same logic for the segment
          // prerenders.
          //
          // If client param parsing is not enabled, we have to use the
          // allowQuery because the segment payloads will contain dynamic
          // segment values.
          const segmentAllowQuery = routesManifest.rsc.clientParamParsing
            ? ctx.htmlAllowQuery
            : ctx.dataAllowQuery

          for (const segmentPath of meta.segmentPaths) {
            const outputSegmentPath =
              path.join(
                normalizedRoute + prefetchSegmentDirSuffix,
                segmentPath
              ) + prefetchSegmentSuffix

            // Only use the fallback value when the allowQuery is defined and
            // either: (1) it is empty, meaning segments do not vary by params,
            // or (2) client param parsing is enabled, meaning the segment
            // payloads are safe to reuse across params.
            const shouldAttachSegmentFallback =
              segmentAllowQuery &&
              (segmentAllowQuery.length === 0 ||
                routesManifest.rsc.clientParamParsing)

            const fallbackPathname = shouldAttachSegmentFallback
              ? path.join(segmentsDir, segmentPath + prefetchSegmentSuffix)
              : undefined

            outputs.prerenders.push({
              id: outputSegmentPath,
              pathname: outputSegmentPath,
              type: AdapterOutputType.PRERENDER,
              parentOutputId: initialOutput.parentOutputId,
              groupId: initialOutput.groupId,

              route: initialOutput.route,

              config: {
                ...initialOutput.config,
                bypassFor: undefined,
                partialFallback: initialOutput.config.partialFallback,
              },

              fallback: {
                filePath: fallbackPathname,
                postponedState: undefined,
                initialExpiration: initialOutput.fallback?.initialExpiration,
                initialRevalidate: initialOutput.fallback?.initialRevalidate,

                initialHeaders: {
                  ...getRscHeaders(meta.headers),
                  ...getRscHeaders(initialOutput.fallback?.initialHeaders),
                  vary: varyHeader,
                  'content-type': rscContentTypeHeader,
                  [didPostponeHeader]: '2',
                },
              },
            } satisfies AdapterOutput['PRERENDER'])
          }
        }
      }

      let prerenderGroupId = 1

      type AppRouteMeta = {
        segmentPaths?: string[]
        postponed?: string
        headers?: Record<string, string>
        status?: number
      }

      const getAppRouteMeta = async (
        route: string,
        isAppPage: boolean
      ): Promise<AppRouteMeta> => {
        const meta: AppRouteMeta = isAppPage
          ? JSON.parse(
              await fs
                .readFile(getPrerenderFilePath(route, true, '.meta'), 'utf8')
                .catch(() => '{}')
            )
          : {}

        if (meta.headers) {
          // normalize these for consistency
          for (const key of Object.keys(meta.headers)) {
            const keyLower = key.toLowerCase()
            let value = meta.headers[key]

            // normalize values to strings (e.g. set-cookie can be an array)
            if (Array.isArray(value)) {
              value = value.join(', ')
            } else if (typeof value !== 'string') {
              value = String(value)
            }

            if (keyLower !== key) {
              delete meta.headers[key]
            }
            meta.headers[keyLower] = value
          }
        }

        return meta
      }

      const filePathCache = new Map<string, Promise<boolean>>()
      const cachedFilePathCheck = async (filePath: string) => {
        if (filePathCache.has(filePath)) {
          return filePathCache.get(filePath)
        }
        const newCheck = fs
          .access(filePath)
          .then(() => true)
          .catch(() => false)
        filePathCache.set(filePath, newCheck)

        return newCheck
      }

      for (const route in prerenderManifest.routes) {
        const {
          initialExpireSeconds: initialExpiration,
          initialRevalidateSeconds: initialRevalidate,
          initialHeaders,
          initialStatus,
          dataRoute,
          renderingMode,
          routeType,
          response,
          compute,
          htmlSize,
          allowHeader,
          experimentalBypassFor,
        } = prerenderManifest.routes[route]

        const srcRoute = prerenderManifest.routes[route].srcRoute || route
        const srcRouteInfo = prerenderManifest.dynamicRoutes[srcRoute]

        const isAppPage =
          Boolean(appOutputMap[srcRoute]) || srcRoute === '/_not-found'

        const isNotFoundTrue = prerenderManifest.notFoundRoutes.includes(route)

        let allowQuery: string[] | undefined
        const routeKeys = routesManifest.dynamicRoutes.find(
          (item) => item.page === srcRoute
        )?.routeKeys

        if (!isDynamicRoute(route)) {
          // for non-dynamic routes we use an empty array since
          // no query values bust the cache for non-dynamic prerenders
          // prerendered paths also do not pass allowQuery as they match
          // during handle: 'filesystem' so should not cache differently
          // by query values
          allowQuery = []
        } else if (routeKeys) {
          // if we have routeKeys in the routes-manifest we use those
          // for allowQuery for dynamic routes
          allowQuery = Object.values(routeKeys)
        }

        let filePath = getPrerenderFilePath(
          route,
          isAppPage,
          isAppPage && !dataRoute ? '.body' : '.html'
        )

        if (staticMetadataPrerenders.has(route)) {
          // For static metadata from app router, check if the .body file exists
          const staticMetadataFilePath = getPrerenderFilePath(
            route,
            true,
            '.body'
          )
          if (await cachedFilePathCheck(staticMetadataFilePath)) {
            outputs.staticFiles.push({
              id: route,
              pathname: route,
              type: AdapterOutputType.STATIC_FILE,
              filePath: staticMetadataFilePath,
              immutableHash: undefined,
            })
            continue
          }
        }

        // we use the static 404 for notFound: true if available
        // if not we do a blocking invoke on first request
        if (isNotFoundTrue && hasStatic404) {
          const locale =
            config.i18n &&
            normalizeLocalePath(route, config.i18n?.locales).detectedLocale

          for (const currentFilePath of [
            getPrerenderFilePath(
              path.posix.join('/', locale || '', '404'),
              false,
              '.html'
            ),
            getPrerenderFilePath('/404', false, '.html'),
          ]) {
            if (await cachedFilePathCheck(currentFilePath)) {
              filePath = currentFilePath
              break
            }
          }
        }

        const meta = await getAppRouteMeta(route, isAppPage)

        // If we already have a complete 404.html, favor that instead of the
        // _not-found prerender. A route with postponed state only produced a
        // shell, so preserve its prerender output in order to resume it.
        if (srcRoute === '/_not-found' && hasStatic404 && !meta.postponed) {
          continue
        }

        let htmlAllowQuery = allowQuery
        let dataAllowQuery = allowQuery
        const dataInitialHeaders: Record<string, string> = {}

        // We additionally vary based on if there's a postponed prerender
        // because if there isn't, then that means that we generated an
        // empty shell, and producing an empty RSC shell would be a waste.
        // If there is a postponed prerender, then the RSC shell would be
        // non-empty, and it would be valuable to also generate an empty
        // RSC shell.
        if (meta.postponed) {
          htmlAllowQuery = []

          if (routesManifest.rsc.dynamicRSCPrerender) {
            // If client param parsing is enabled, we follow the same logic as the
            // HTML allowQuery as it's already going to vary based on if there's a
            // static shell generated or if there's fallback root params. If there
            // are fallback root params, and we can serve a fallback, then we
            // should follow the same logic for the dynamic RSC routes.
            //
            // If client param parsing is not enabled, we have to use the
            // allowQuery because the RSC payloads will contain dynamic segment
            // values.
            if (routesManifest.rsc.clientParamParsing) {
              dataAllowQuery = htmlAllowQuery
            }
          }
        }

        if (renderingMode === RenderingMode.PARTIALLY_STATIC) {
          // Dynamic RSC requests cannot be cached, so we explicity set it
          // here to ensure that the response is not cached by the browser.
          dataInitialHeaders['cache-control'] =
            'private, no-store, no-cache, max-age=0, must-revalidate'
        }

        const classification = getPrerenderClassification(
          route,
          routeType,
          response,
          compute,
          htmlSize
        )

        let bypassFor: PrerenderBypassCondition[] | undefined
        if (isAppPage && srcRoute !== '/_not-found') {
          bypassFor = experimentalBypassFor
          if (appOutputMap[srcRoute]?.type === AdapterOutputType.APP_PAGE) {
            bypassFor = getPrerenderBypassFor(experimentalBypassFor)
          }
        }

        const initialOutput: AdapterOutput['PRERENDER'] = {
          id: route,
          type: AdapterOutputType.PRERENDER,
          pathname: route,
          parentOutputId:
            srcRoute === '/_not-found'
              ? srcRoute
              : getParentOutput(srcRoute, route).id,
          groupId: prerenderGroupId,

          route: srcRoute,

          pprChain:
            isAppPage && renderingMode === RenderingMode.PARTIALLY_STATIC
              ? {
                  headers: {
                    [NEXT_RESUME_HEADER]: '1',
                  },
                }
              : undefined,

          // This describes the whole source page, not just its least-specific
          // matcher. A closed prefix with an open suffix must remain callable
          // for paths that weren't rendered at build time.
          parentFallbackMode:
            srcRouteInfo?.fallback === false &&
            sourcesWithOpenFallbacks.has(srcRoute)
              ? undefined
              : srcRouteInfo?.fallback,

          fallback:
            !isNotFoundTrue || (isNotFoundTrue && hasStatic404)
              ? {
                  filePath,
                  postponedState: undefined,
                  initialStatus:
                    initialStatus ??
                    meta.status ??
                    (isNotFoundTrue ? 404 : undefined),
                  initialHeaders: {
                    ...initialHeaders,
                    vary: varyHeader,
                    'content-type': HTML_CONTENT_TYPE_HEADER,
                    ...meta.headers,
                  },
                  initialExpiration,
                  initialRevalidate:
                    typeof initialRevalidate === 'undefined'
                      ? 1
                      : initialRevalidate,
                }
              : undefined,
          config: {
            allowQuery,
            allowHeader,
            renderingMode,
            bypassFor,
            bypassToken: previewProps.previewModeId,
          },
        }
        // The primary output uses the HTML or Route Handler classification.
        // Full-route RSC outputs derive their own classification below. The
        // shallow spread shares `fallback` by reference, so handleAppMeta's
        // postponedState mutation still reaches this output.
        outputs.prerenders.push({ ...initialOutput, ...classification })

        if (!isAppPage && appPageKeys && appPageKeys.length > 0) {
          const rscPage = `${route === '/' ? '/index' : route}.rsc`
          outputs.staticFiles.push({
            id: rscPage,
            pathname: rscPage,
            type: AdapterOutputType.STATIC_FILE,
            filePath: rscFallbackPath,
            immutableHash: undefined,
          })
        }

        if (dataRoute) {
          const rscClassification = isAppPage
            ? getRscPrerenderClassification(prerenderManifest.routes[route])
            : undefined
          const dataFilePath = getPrerenderFilePath(
            route,
            isAppPage,
            isAppPage ? '.rsc' : '.json'
          )
          let postponed = meta.postponed

          if (
            renderingMode === RenderingMode.PARTIALLY_STATIC &&
            !(await cachedFilePathCheck(dataFilePath))
          ) {
            outputs.prerenders.push({
              ...initialOutput,
              ...rscClassification,
              id: dataRoute,
              pathname: dataRoute,
              fallback: {
                ...initialOutput.fallback,
                postponedState: postponed,
                initialStatus: undefined,
                initialHeaders: {
                  ...getRscHeaders(initialOutput.fallback?.initialHeaders),
                  ...dataInitialHeaders,
                  'content-type': isAppPage
                    ? rscContentTypeHeader
                    : JSON_CONTENT_TYPE_HEADER,
                },
                filePath: undefined,
              },
            })
          } else {
            outputs.prerenders.push({
              ...initialOutput,
              ...rscClassification,
              id: dataRoute,
              pathname: dataRoute,
              fallback: isNotFoundTrue
                ? undefined
                : {
                    ...initialOutput.fallback,
                    initialStatus: undefined,
                    initialHeaders: {
                      ...getRscHeaders(initialOutput.fallback?.initialHeaders),
                      ...dataInitialHeaders,
                      'content-type': isAppPage
                        ? rscContentTypeHeader
                        : JSON_CONTENT_TYPE_HEADER,
                    },
                    postponedState: undefined,
                    filePath: dataFilePath,
                  },
            })
          }
        }

        if (isAppPage) {
          await handleAppMeta(route, initialOutput, meta, {
            htmlAllowQuery,
            dataAllowQuery,
          })
        }
        prerenderGroupId += 1
      }

      for (const dynamicRoute in prerenderManifest.dynamicRoutes) {
        if (isStaticMetadataFile(dynamicRoute)) {
          continue
        }

        const {
          fallback,
          fallbackExpire,
          fallbackRevalidate,
          fallbackHeaders,
          fallbackStatus,
          fallbackSourceRoute,
          fallbackRootParams,
          remainingPrerenderableParams,
          allowHeader,
          dataRoute,
          renderingMode,
          routeType,
          response,
          compute,
          htmlSize,
          experimentalBypassFor,
        } = prerenderManifest.dynamicRoutes[dynamicRoute]

        const srcRoute = fallbackSourceRoute || dynamicRoute
        const parentOutput = getParentOutput(srcRoute, dynamicRoute)
        const isAppPage = Boolean(appOutputMap[srcRoute])

        const meta = await getAppRouteMeta(dynamicRoute, isAppPage)
        const routeKeys =
          routesManifest.dynamicRoutes.find(
            (item) => item.page === dynamicRoute
          )?.routeKeys || {}
        const allowQuery = Object.values(routeKeys)
        const partialFallback =
          // Partial fallback shells are only emitted when Partial Prefetching
          // is enabled in the app's Next.js config.
          Boolean(config.partialPrefetching) &&
          isAppPage &&
          remainingPrerenderableParams !== undefined &&
          remainingPrerenderableParams.length > 0 &&
          renderingMode === RenderingMode.PARTIALLY_STATIC &&
          typeof fallback === 'string' &&
          Boolean(meta.postponed)

        const canEmitPartialFallback =
          partialFallback && fallbackRootParams?.length === 0
        let htmlAllowQuery = allowQuery
        let didFilterBlockingAllowQuery = false

        // We only want to vary on the shell contents if there is a fallback
        // present and able to be served.
        if (typeof fallback === 'string') {
          if (fallbackRootParams && fallbackRootParams.length > 0) {
            htmlAllowQuery = fallbackRootParams.map(
              (paramName) => `${NEXT_QUERY_PARAM_PREFIX}${paramName}`
            )
          }

          // We additionally vary based on if there's a postponed prerender
          // because if there isn't, then that means that we generated an
          // empty shell, and producing an empty RSC shell would be a waste.
          // If there is a postponed prerender, then the RSC shell would be
          // non-empty, and it would be valuable to also generate an empty
          // RSC shell.
          else if (meta.postponed) {
            // If there's postponed fallback content, we usually collapse to a shared shell (`[]`).
            // For partial fallbacks in cache components, keep only the
            // params that can still complete this shell.
            const remainingPrerenderableQueryKeys = new Set(
              (remainingPrerenderableParams ?? []).map(
                (param) => `${NEXT_QUERY_PARAM_PREFIX}${param.paramName}`
              )
            )
            htmlAllowQuery =
              canEmitPartialFallback && routesManifest.rsc.clientParamParsing
                ? Object.values(routeKeys).filter((routeKey) =>
                    remainingPrerenderableQueryKeys.has(routeKey)
                  )
                : []
          }
        } else if (
          fallback === null &&
          isAppPage &&
          renderingMode === RenderingMode.PARTIALLY_STATIC &&
          routesManifest.rsc.clientParamParsing &&
          remainingPrerenderableParams !== undefined
        ) {
          // BLOCKING entries (no servable fallback) still cache their
          // on-demand renders, so the same cache-key contract applies as for
          // partial fallbacks: only params that `generateStaticParams` can
          // still provide may partition the cache — root params (which are
          // always provided) and the remaining prerenderable params.
          // Including a never-prerenderable param would create a cache entry
          // per param value and resolve the param into the cached content,
          // so it must be stripped from the request instead, which defers it
          // to a per-request resume.
          const prerenderableQueryKeys = new Set<string>()
          for (const paramName of fallbackRootParams ?? []) {
            prerenderableQueryKeys.add(`${NEXT_QUERY_PARAM_PREFIX}${paramName}`)
          }
          for (const param of remainingPrerenderableParams) {
            prerenderableQueryKeys.add(
              `${NEXT_QUERY_PARAM_PREFIX}${param.paramName}`
            )
          }
          htmlAllowQuery = allowQuery.filter((routeKey) =>
            prerenderableQueryKeys.has(routeKey)
          )
          didFilterBlockingAllowQuery = true
        }

        // app router dynamic route fallbacks don't have the extension so
        // ensure it's added here
        const fallbackHtmlFile =
          typeof fallback === 'string'
            ? fallback.endsWith('.html')
              ? fallback
              : `${fallback}.html`
            : undefined

        const fallbackHtmlPath =
          fallbackHtmlFile !== undefined
            ? getPrerenderFilePath(
                fallbackHtmlFile.replace(/\.html$/, ''),
                isAppPage,
                '.html'
              )
            : undefined

        const classification = getPrerenderClassification(
          dynamicRoute,
          routeType,
          response,
          compute,
          htmlSize
        )

        let bypassFor: PrerenderBypassCondition[] | undefined
        if (isAppPage) {
          bypassFor = experimentalBypassFor
          if (appOutputMap[srcRoute]?.type === AdapterOutputType.APP_PAGE) {
            bypassFor = getPrerenderBypassFor(experimentalBypassFor)
          }
        }

        const initialOutput: AdapterOutput['PRERENDER'] = {
          id: dynamicRoute,
          type: AdapterOutputType.PRERENDER,
          pathname: dynamicRoute,
          parentOutputId: parentOutput.id,
          groupId: prerenderGroupId,

          route: srcRoute,

          pprChain:
            isAppPage && renderingMode === RenderingMode.PARTIALLY_STATIC
              ? {
                  headers: {
                    [NEXT_RESUME_HEADER]: '1',
                  },
                }
              : undefined,

          fallback:
            fallbackHtmlPath !== undefined
              ? {
                  filePath: fallbackHtmlPath,
                  postponedState: undefined,
                  initialStatus: fallbackStatus ?? meta.status,
                  initialHeaders: {
                    ...fallbackHeaders,
                    ...(appPageKeys?.length ? { vary: varyHeader } : {}),
                    'content-type': HTML_CONTENT_TYPE_HEADER,
                    ...meta.headers,
                  },
                  initialExpiration: fallbackExpire,
                  initialRevalidate: fallbackRevalidate ?? 1,
                }
              : undefined,
          config: {
            allowQuery: htmlAllowQuery,
            allowHeader,
            renderingMode,
            partialFallback: canEmitPartialFallback || undefined,
            bypassFor,
            bypassToken: previewProps.previewModeId,
          },
        }

        if (!config.i18n || isAppPage) {
          // The primary output uses the HTML classification. Full-route RSC
          // outputs derive their own classification below. The shallow spread
          // shares `fallback` by reference, so handleAppMeta's postponedState
          // mutation still reaches this output.
          outputs.prerenders.push({ ...initialOutput, ...classification })

          if (
            !isAppPage &&
            fallback !== false &&
            appPageKeys &&
            appPageKeys.length > 0
          ) {
            const rscPage = `${srcRoute === '/' ? '/index' : srcRoute}.rsc`
            outputs.staticFiles.push({
              id: rscPage,
              pathname: rscPage,
              type: AdapterOutputType.STATIC_FILE,
              filePath: rscFallbackPath,
              immutableHash: undefined,
            })
          }

          let dataAllowQuery = allowQuery
          const dataInitialHeaders: Record<string, string> = {}

          if (meta.postponed && routesManifest.rsc.dynamicRSCPrerender) {
            // If client param parsing is enabled, we follow the same logic as the
            // HTML allowQuery as it's already going to vary based on if there's a
            // static shell generated or if there's fallback root params. If there
            // are fallback root params, and we can serve a fallback, then we
            // should follow the same logic for the dynamic RSC routes.
            //
            // If client param parsing is not enabled, we have to use the
            // allowQuery because the RSC payloads will contain dynamic segment
            // values.
            if (routesManifest.rsc.clientParamParsing) {
              dataAllowQuery = htmlAllowQuery
            }
          } else if (didFilterBlockingAllowQuery) {
            // Blocking entries have no fallback shell whose presence could
            // make the data route vary differently from the HTML route: the
            // on-demand data render is cached under the same
            // prerenderable-params-only contract.
            dataAllowQuery = htmlAllowQuery
          }

          if (renderingMode === RenderingMode.PARTIALLY_STATIC) {
            // Dynamic RSC requests cannot be cached, so we explicity set it
            // here to ensure that the response is not cached by the browser.
            dataInitialHeaders['cache-control'] =
              'private, no-store, no-cache, max-age=0, must-revalidate'
          }

          if (isAppPage) {
            await handleAppMeta(dynamicRoute, initialOutput, meta, {
              htmlAllowQuery,
              dataAllowQuery,
            })
          }

          if (renderingMode === RenderingMode.PARTIALLY_STATIC) {
            outputs.prerenders.push({
              ...initialOutput,
              ...getRscPrerenderClassification(
                prerenderManifest.dynamicRoutes[dynamicRoute]
              ),
              id: `${dynamicRoute}.rsc`,
              pathname: `${dynamicRoute}.rsc`,
              fallback: {
                ...initialOutput.fallback,
                filePath: undefined,
                postponedState: meta.postponed,
                initialStatus: undefined,
                initialHeaders: {
                  ...getRscHeaders(initialOutput.fallback?.initialHeaders),
                  ...dataInitialHeaders,
                  'content-type': isAppPage
                    ? rscContentTypeHeader
                    : JSON_CONTENT_TYPE_HEADER,
                },
              },

              config: {
                ...initialOutput.config,
                allowQuery: dataAllowQuery,
                partialFallback: undefined,
              },
            })
          } else if (dataRoute) {
            outputs.prerenders.push({
              ...initialOutput,
              ...getRscPrerenderClassification(
                isAppPage
                  ? prerenderManifest.dynamicRoutes[dynamicRoute]
                  : undefined
              ),
              id: dataRoute,
              pathname: dataRoute,
              fallback: undefined,
              config: {
                ...initialOutput.config,
                partialFallback: undefined,
              },
            })
          }
          prerenderGroupId += 1
        } else {
          for (const locale of config.i18n.locales) {
            const currentOutput: AdapterOutput['PRERENDER'] = {
              ...initialOutput,
              pathname: path.posix.join(`/${locale}`, initialOutput.pathname),
              id: path.posix.join(`/${locale}`, initialOutput.id),
              fallback:
                fallbackHtmlFile !== undefined
                  ? {
                      ...initialOutput.fallback,
                      initialStatus: undefined,
                      postponedState: undefined,
                      filePath: getPrerenderFilePath(
                        path.posix.join(
                          '/',
                          locale,
                          fallbackHtmlFile.replace(/\.html$/, '')
                        ),
                        false,
                        '.html'
                      ),
                    }
                  : undefined,
              groupId: prerenderGroupId,
            }
            outputs.prerenders.push(currentOutput)

            if (
              !isAppPage &&
              fallback !== false &&
              appPageKeys &&
              appPageKeys.length > 0
            ) {
              const rscPage = `${path.posix.join(`/${locale}`, initialOutput.pathname)}.rsc`
              outputs.staticFiles.push({
                id: rscPage,
                pathname: rscPage,
                type: AdapterOutputType.STATIC_FILE,
                filePath: rscFallbackPath,
                immutableHash: undefined,
              })
            }

            if (dataRoute) {
              const dataPathname = path.posix.join(
                `/_next/data`,
                buildId,
                locale,
                dynamicRoute + '.json'
              )
              outputs.prerenders.push({
                ...initialOutput,
                id: dataPathname,
                pathname: dataPathname,
                // data route doesn't have skeleton fallback
                fallback: undefined,
                config: {
                  ...initialOutput.config,
                  partialFallback: undefined,
                },
                groupId: prerenderGroupId,
              })
            }
            prerenderGroupId += 1
          }
        }
      }

      // ensure 404
      const staticErrorDocs = [
        ...(hasStatic404 ? ['/404'] : []),
        ...(hasStatic500 ? ['/500'] : []),
      ]

      for (const errorDoc of staticErrorDocs) {
        const errorDocPath = path.posix.join(
          '/',
          config.i18n?.defaultLocale || '',
          errorDoc
        )

        if (!prerenderManifest.routes[errorDocPath]) {
          for (const currentDocPath of [
            errorDocPath,
            ...(config.i18n?.locales
              ?.filter((locale) => locale !== config.i18n?.defaultLocale)
              .map((locale) => path.posix.join('/', locale, errorDoc)) || []),
          ]) {
            // skip if this static file was already emitted for an
            // auto-static-optimized page above to avoid duplicate entries
            if (emittedStaticFilePathnames.has(currentDocPath)) {
              continue
            }

            const currentFilePath = path.join(
              pagesDistDir,
              `${currentDocPath}.html`
            )
            if (await cachedFilePathCheck(currentFilePath)) {
              outputs.staticFiles.push({
                pathname: currentDocPath,
                id: currentDocPath,
                type: AdapterOutputType.STATIC_FILE,
                filePath: currentFilePath,
                immutableHash: undefined,
              })
            }
          }
        }
      }
    }

    // An App Router page function also serves the `.rsc` form of its request.
    // No separate `.rsc` function is emitted: routing sends an `X.rsc` request
    // that no prerendered output serves to the function `X`. Route handlers
    // have no `.rsc` form. Collect the pathnames before the base path is added
    // to them.
    const rscFunctionPathnames = new Set(
      outputs.appPages.map((output) => output.pathname)
    )
    const appRoutePathnames = new Set(
      outputs.appRoutes.map((output) => output.pathname)
    )
    // The prerendered `.rsc` outputs. A route rule may only rewrite to an
    // `X.rsc` pathname when one of these exists for it. Some adapters continue
    // routing with the rewritten path when it doesn't, and a later rule can
    // then capture a placeholder such as `[slug]` as a param value.
    const rscOutputPathnames = new Set(
      outputs.prerenders
        .map((output) => output.pathname)
        .filter((pathname) => pathname.endsWith('.rsc'))
    )
    // The pages that have prerendered per-segment outputs (`X.segments/...`).
    const rscSegmentOutputPages = new Set(
      [...rscOutputPathnames]
        .filter((pathname) => pathname.includes('.segments/'))
        .map((pathname) => pathname.slice(0, pathname.indexOf('.segments/')))
    )

    normalizePathnames(config, outputs)

    const dynamicRoutes: DynamicRouteItem[] = []
    const dynamicDataRoutes: DynamicRouteItem[] = []
    const dynamicSegmentRoutes: DynamicRouteItem[] = []
    const staticRscRoutes: RewriteItem[] = []

    const getDestinationQuery = (routeKeys: Record<string, string>) => {
      const items = Object.entries(routeKeys ?? {})
      if (items.length === 0) return ''

      return '?' + items.map(([key, value]) => `${value}=$${key}`).join('&')
    }

    // The valid bypass token admits both Draft Mode and legacy Preview Mode.
    // Pages Router validates legacy preview data after routing.
    const fallbackFalseHasCondition: RouteHas[] = [
      {
        type: 'cookie',
        key: '__prerender_bypass',
        value: previewProps.previewModeId,
      },
    ]

    // Without this collapse the loop below emits one entry per shell.
    const fallbackShellRuns = config.experimental.collapseAdapterRoutes
      ? collectFallbackShellRuns(
          routesManifest.dynamicRoutes,
          (page) => prerenderManifest.dynamicRoutes[page]?.fallback === false
        )
      : undefined
    const escapedBasePath =
      config.basePath && config.basePath !== '/'
        ? escapeStringRegexp(path.posix.join('/', config.basePath))
        : ''

    for (const route of routesManifest.dynamicRoutes) {
      // An earlier entry in this loop serves this shell.
      if (fallbackShellRuns?.replacedPages.has(route.page)) {
        continue
      }

      const fallbackShellRun = fallbackShellRuns?.byRepresentativePage.get(
        route.page
      )

      const shouldLocalize = Boolean(config.i18n)

      const routeRegex = getNamedRouteRegex(route.page, {
        prefixRouteKeys: true,
      })

      const isFallbackFalse =
        prerenderManifest.dynamicRoutes[route.page]?.fallback === false

      // An entry for a whole run of shells matches every prefix in that run.
      // The destination copies the prefix that matched.
      //
      // The prefix and RSC suffix use unnamed captures. Adapters can forward
      // named captures to the application query when they bypass prerendered
      // output.
      //
      // This replacement runs on the pattern for the page, and `sourceRegex`
      // below prefixes the result with the base path and the locale group. That
      // order is deliberate. The search text anchors at `^`, and here that
      // anchor is the start of the page path. On `sourceRegex` the same anchor
      // is the start of the base path. A replacement there would match a base
      // path such as `/de/x`, and it would rewrite that base path instead of
      // the page path.
      const pagePattern = fallbackShellRun
        ? routeRegex.namedRegex.replace(
            `^/${escapeStringRegexp(fallbackShellRun.prefixes[0])}/`,
            () =>
              `^/(${fallbackShellRun.prefixes
                .map((prefix) => escapeStringRegexp(prefix))
                .join('|')})/`
          )
        : routeRegex.namedRegex
      const pagePath = fallbackShellRun
        ? path.posix.join(
            '/',
            shouldLocalize ? '$2' : '$1',
            fallbackShellRun.tail
          )
        : route.page

      const sourceRegex = pagePattern.replace(
        '^',
        () =>
          `^${escapedBasePath}[/]?${shouldLocalize ? '(?<nextLocale>[^/]{1,})' : ''}`
      )
      const destination =
        path.posix.join(
          '/',
          config.basePath,
          shouldLocalize ? '/$nextLocale' : '',
          pagePath
        ) + getDestinationQuery(route.routeKeys)
      // Count capture names, not parameter names. An interception route can
      // capture the same parameter with both nxtP and nxtI names.
      const suffixCaptureIndex =
        Object.keys(routeRegex.routeKeys).length +
        (shouldLocalize ? 1 : 0) +
        (fallbackShellRun ? 1 : 0) +
        1

      const hasAppPages = Boolean(appPageKeys && appPageKeys.length > 0)

      const suffixedHas =
        isFallbackFalse && !pageKeys.includes(route.page)
          ? fallbackFalseHasCondition
          : undefined
      const plainHas = isFallbackFalse ? fallbackFalseHasCondition : undefined

      // A single entry can serve both forms of the request only when both carry
      // the same conditions. A pages router route with `fallback: false` is the
      // one case where they differ: it requires the bypass cookie on the
      // plain form, and not on the suffixed form. An entry holds one set of
      // conditions, so that case keeps a separate entry per form.
      const canMergeSuffixedAndPlain =
        config.experimental.collapseAdapterRoutes &&
        hasAppPages &&
        suffixedHas === plainHas

      // No `.rsc` function exists for an App Router page, so no route may
      // rewrite a request for one to an `X.rsc` or `X.segments/...` path that
      // no prerendered output serves. Some adapters continue routing with the
      // rewritten path when its output is missing, and a later entry can then
      // capture a placeholder such as `[slug]` as a param value.
      //
      // - A page with prerendered `.rsc` output keeps the suffixed entry, which
      //   resolves each suffix to its prerendered output.
      // - A page with no prerendered `.rsc` or segment output sends both
      //   suffixes straight to its function.
      // - A page with segment outputs but no `.rsc` output sends only the
      //   `.rsc` suffix to its function.
      // - A route handler has no `.rsc` form, and matches its plain path only.
      //
      // The function entry precedes the entries that match the plain path,
      // whose last parameter would otherwise capture the suffix. A run of
      // fallback shells whose pages disagree keeps the suffixed entry, and the
      // function entry follows it, so it only catches the pages that the
      // suffixed entry leaves unresolved.
      const routePages = fallbackShellRun
        ? fallbackShellRun.prefixes.map((prefix) =>
            path.posix.join('/', prefix, fallbackShellRun.tail)
          )
        : [route.page]
      const isAppPage = routePages.every((page) =>
        rscFunctionPathnames.has(page)
      )
      const pagesWithRscOutput = routePages.filter((page) =>
        rscOutputPathnames.has(`${page}.rsc`)
      ).length
      const pagesWithSegmentOutput = routePages.filter((page) =>
        rscSegmentOutputPages.has(page)
      ).length
      // A route handler has no `.rsc` form, so its entry matches the plain
      // path only, and a `.rsc` ending is part of its last parameter.
      const isAppRoute = routePages.every((page) => appRoutePathnames.has(page))
      const routesRscToFunction = isAppPage && pagesWithRscOutput === 0
      const routesSegmentsToFunction =
        routesRscToFunction && pagesWithSegmentOutput === 0
      const matchesPlainPathOnly = routesSegmentsToFunction || isAppRoute
      const rscSuffixPattern = routesRscToFunction
        ? '\\.segments/.+\\.segment\\.rsc'
        : '\\.rsc|\\.segments/.+\\.segment\\.rsc'
      const rscFunctionRoute: DynamicRouteItem | undefined =
        isAppPage && pagesWithRscOutput < routePages.length
          ? {
              source: pagePath + '.rsc',
              sourceRegex: sourceRegex.replace(
                new RegExp(escapeStringRegexp('(?:/)?$')),
                routesSegmentsToFunction
                  ? '(?:\\.rsc|\\.segments/.+\\.segment\\.rsc)(?:/)?$'
                  : '\\.rsc(?:/)?$'
              ),
              destination,
              has: suffixedHas,
              missing: undefined,
            }
          : undefined

      if (canMergeSuffixedAndPlain) {
        // One entry serves every form of a request for this page:
        //
        // - The document at the page path.
        // - The `.rsc` payload.
        // - A per-segment prefetch.
        //
        // The suffix group ends with an empty alternative. The group therefore
        // always matches, and it captures an empty string for a request that
        // carries no suffix. The destination copies what the group captured.
        //
        // An optional group is unsafe here. An adapter, or the router that
        // consumes its output, can resolve the placeholders in a destination
        // from the match result rather than from the pattern. A group that does
        // not match is then absent from that result, and the destination
        // placeholder stays unresolved.
        if (rscFunctionRoute && routesRscToFunction) {
          dynamicRoutes.push(rscFunctionRoute)
        }
        dynamicRoutes.push(
          matchesPlainPathOnly
            ? {
                source: pagePath,
                sourceRegex,
                destination,
                has: plainHas,
                missing: undefined,
              }
            : {
                source: pagePath,
                sourceRegex: sourceRegex.replace(
                  new RegExp(escapeStringRegexp('(?:/)?$')),
                  `(${rscSuffixPattern}|)(?:/)?$`
                ),
                destination: destination.replace(
                  /($|\?)/,
                  (separator) => `$${suffixCaptureIndex}${separator}`
                ),
                has: plainHas,
                missing: undefined,
              }
        )
        if (rscFunctionRoute && !routesRscToFunction) {
          dynamicRoutes.push(rscFunctionRoute)
        }
      } else {
        // This route serves two kinds of request for the page: a request for
        // the `.rsc` payload, and a per-segment prefetch request. The suffix
        // group accepts both forms, and the destination copies the matched
        // suffix, so each request resolves to the artifact that it asks for.
        if (rscFunctionRoute && routesRscToFunction) {
          dynamicRoutes.push(rscFunctionRoute)
        }
        if (hasAppPages && !matchesPlainPathOnly) {
          dynamicRoutes.push({
            source: pagePath + '.rsc',
            sourceRegex: sourceRegex.replace(
              new RegExp(escapeStringRegexp('(?:/)?$')),
              `(${rscSuffixPattern})(?:/)?$`
            ),
            destination: destination.replace(
              /($|\?)/,
              (separator) => `$${suffixCaptureIndex}${separator}`
            ),
            has: suffixedHas,
            missing: undefined,
          })
        }
        if (rscFunctionRoute && !routesRscToFunction) {
          dynamicRoutes.push(rscFunctionRoute)
        }

        // needs basePath and locale handling if pages router
        dynamicRoutes.push({
          source: pagePath,
          sourceRegex,
          destination,
          has: plainHas,
          missing: undefined,
        })
      }

      // The entries above resolve a per-segment request on their own, because
      // the suffix group or the function entry accepts a segment path. A build
      // that turns the collapse off emits a dedicated route for each segment,
      // and the table lists those before those entries.
      if (!config.experimental.collapseAdapterRoutes) {
        for (const segmentRoute of route.prefetchSegmentDataRoutes || []) {
          dynamicSegmentRoutes.push({
            source: route.page,
            sourceRegex: segmentRoute.source.replace(
              '^',
              () => `^${escapedBasePath}[/]?`
            ),
            destination: path.posix.join(
              '/',
              config.basePath,
              segmentRoute.destination +
                getDestinationQuery(segmentRoute.routeKeys)
            ),
            has: undefined,
            missing: undefined,
          })
        }
      }
    }

    // A request for `X.rsc`, or a per-segment prefetch `X.segments/...` that
    // no prerendered segment serves, goes to the function `X` of a static App
    // Router page that has no prerendered `X.rsc` output. A page with one keeps
    // its `.rsc` and segment requests on the prerendered outputs, which the
    // output check serves first.
    //
    // These rewrites lead `afterFiles`, so they run after the output check,
    // like the `.rsc` function outputs they replace, but before any user
    // afterFiles rewrite. The pattern already matches the RSC suffixes, so it
    // must not be extended by adapters that add an optional `.rsc` suffix to
    // user rewrites ending in an escaped optional slash (`(?:\/)?$`): that
    // would also match a doubled suffix. It ends in an unescaped `(?:/)?$`
    // instead, and defines an always-empty `rscsuff` group for adapters that
    // append `$rscsuff` to every afterFiles destination.
    //
    // Routes usually match case-insensitively, while an exact output only
    // matches its own case. For a page other than the root, the destination
    // therefore copies the base path and the page path from the request,
    // instead of naming the page. A request in the exact case reaches the
    // function, and a request in another case rewrites to a path that no
    // output serves. Routing then treats it like any other unknown path.
    //
    // The suffix and the extra `/index` prefix that `normalizePagePath` adds
    // to a page under `/index` match in any case. The root page's rewrite from
    // `/index.rsc` names its destination, so its whole pattern, including the
    // base path, also matches in any case.
    for (const pathname of rscFunctionPathnames) {
      if (isDynamicRoute(pathname)) {
        continue
      }
      const normalizedPathname = normalizePagePath(pathname)
      if (rscOutputPathnames.has(`${normalizedPathname}.rsc`)) {
        continue
      }
      const rscSuffix =
        '(?:\\.rsc|\\.segments/.+\\.segment\\.rsc)(?<rscsuff>)(?:/)?$'
      const isRoot = pathname === '/'
      staticRscRoutes.push(
        isRoot
          ? {
              source: `${normalizedPathname}.rsc`,
              sourceRegex: `^${escapedBasePath}/index${rscSuffix}`,
              destination: config.basePath || '/',
              has: undefined,
              missing: undefined,
            }
          : {
              source: `${normalizedPathname}.rsc`,
              // `normalizePagePath` maps a page `/index/x` to `/index/index/x`.
              // The first `/index` is matched but not copied.
              sourceRegex: `^(${escapedBasePath})${normalizedPathname === pathname ? '' : '/index'}(${escapeStringRegexp(pathname)})${rscSuffix}`,
              destination: '$1$2',
              has: undefined,
              missing: undefined,
            }
      )
    }

    const needsMiddlewareResolveRoutes =
      outputs.middleware && outputs.pages.length > 0

    const dataRoutePages = new Set([
      ...routesManifest.dataRoutes.map((item) => item.page),
    ])
    const sortedDataPages = sortSortableRoutes([
      ...(needsMiddlewareResolveRoutes
        ? [...staticPages].map((page) => ({ sourcePage: page, page }))
        : []),
      ...routesManifest.dataRoutes.map((item) => ({
        sourcePage: item.page,
        page: item.page,
      })),
    ])

    for (const { page } of sortedDataPages) {
      if (needsMiddlewareResolveRoutes || isDynamicRoute(page)) {
        const shouldLocalize = config.i18n
        const isFallbackFalse =
          prerenderManifest.dynamicRoutes[page]?.fallback === false

        const routeRegex = getNamedRouteRegex(page + '.json', {
          prefixRouteKeys: true,
          includeSuffix: true,
        })
        const isDataRoute = dataRoutePages.has(page)

        const destination = path.posix.join(
          '/',
          config.basePath,
          ...(isDataRoute ? [`_next/data`, buildId] : ''),
          ...(page === '/'
            ? [shouldLocalize ? '$nextLocale.json' : 'index.json']
            : [
                shouldLocalize ? '$nextLocale' : '',
                page +
                  (isDataRoute ? '.json' : '') +
                  getDestinationQuery(routeRegex.routeKeys || {}),
              ])
        )

        dynamicDataRoutes.push({
          source: page,
          sourceRegex:
            shouldLocalize && page === '/'
              ? '^' +
                path.posix.join(
                  '/',
                  config.basePath,
                  '_next/data',
                  escapeStringRegexp(buildId),
                  '(?<nextLocale>[^/]{1,}).json'
                )
              : routeRegex.namedRegex.replace(
                  '^',
                  `^${path.posix.join(
                    '/',
                    config.basePath,
                    `_next/data`,
                    escapeStringRegexp(buildId)
                  )}[/]?${shouldLocalize ? '(?<nextLocale>[^/]{1,})' : ''}`
                ),
          destination,
          has: isFallbackFalse ? fallbackFalseHasCondition : undefined,
          missing: undefined,
        })
      }
    }

    const buildRewriteItem = (route: ManifestRewriteRoute): RewriteItem => {
      const converted = convertRewrites([route], ['nextInternalLocale'])[0]
      const regex = converted.src || route.regex

      return {
        source: route.source,
        sourceRegex: route.internal ? regex : modifyRouteRegex(regex),
        destination: converted.dest || route.destination,
        has: route.has,
        missing: route.missing,
      } satisfies Route
    }

    const buildRouteFromHeader = (route: ManifestHeaderRoute): Route => {
      const converted = convertHeaders([route])[0]
      const regex = converted.src || route.regex
      return {
        source: route.source,
        sourceRegex: route.internal ? regex : modifyRouteRegex(regex),
        headers: 'headers' in converted ? converted.headers || {} : {},
        has: route.has,
        missing: route.missing,
        priority: route.internal || undefined,
      } satisfies Route
    }

    try {
      Log.info(`Running onBuildComplete from ${adapterMod.name}`)

      const combinedDynamicRoutes = [
        ...dynamicDataRoutes,
        ...dynamicSegmentRoutes,
        ...dynamicRoutes,
      ] satisfies Route[]

      const rewrites = {
        beforeFiles: routesManifest.rewrites.beforeFiles.map(buildRewriteItem),
        afterFiles: [
          ...staticRscRoutes,
          ...routesManifest.rewrites.afterFiles.map(buildRewriteItem),
        ],
        fallback: routesManifest.rewrites.fallback.map(buildRewriteItem),
      }

      const redirects = routesManifest.redirects.map((route) => {
        const converted = convertRedirects([route], 307)[0]
        const regex = converted.src || route.regex

        return {
          source: route.source,
          sourceRegex: route.internal ? regex : modifyRouteRegex(regex),
          headers: 'headers' in converted ? converted.headers || {} : {},
          status: converted.status || getRedirectStatus(route),
          has: route.has,
          missing: route.missing,
          priority: route.internal || undefined,
        } satisfies Route
      })

      const headers = routesManifest.headers.map((route) =>
        buildRouteFromHeader(route)
      )
      const onMatchHeaders = routesManifest.onMatchHeaders.map((route) =>
        buildRouteFromHeader(route)
      )

      await adapterMod.onBuildComplete({
        routing: {
          beforeMiddleware: [...headers, ...redirects],
          middlewareMatchers:
            outputs.middleware?.config.matchers?.map((matcher) => ({
              source: matcher.source,
              sourceRegex: matcher.sourceRegex,
              has: matcher.has,
              missing: matcher.missing,
            })) ?? [],
          beforeFiles: rewrites.beforeFiles,
          afterFiles: rewrites.afterFiles,
          dynamicRoutes: combinedDynamicRoutes,
          onMatch: [
            {
              // This ensures we only match known emitted-by-Next.js files and not
              // user-emitted files which may be missing a hash in their filename.
              sourceRegex: `${path.posix.join(config.basePath || '/', '_next/static', `/(?:[^/]+/pages|pages|chunks|immutable|runtime|css|image|media|${escapeStringRegexp(buildId)})/.+`)}`,
              // Next.js assets contain a hash or entropy in their filenames, so they
              // are guaranteed to be unique and cacheable indefinitely.
              headers: {
                'cache-control': `public,max-age=${CACHE_ONE_YEAR_SECONDS},immutable`,
              },
            },
            ...onMatchHeaders,
          ],
          fallback: rewrites.fallback,
          shouldNormalizeNextData: !!needsMiddlewareResolveRoutes,
          rsc: generateRoutesManifest({
            appType,
            pageKeys: {
              pages: pageKeys as string[],
              app: appPageKeys as string[],
            },
            config,
            redirects: [],
            headers: [],
            onMatchHeaders: [],
            rewrites,
            restrictedRedirectPaths: [],
            isAppPPREnabled: config.cacheComponents,
          }).routesManifest.rsc,
        },
        outputs,

        config,
        distDir,
        buildId,
        nextVersion,
        projectDir: dir,
        repoRoot: repoRoot,
      })
    } catch (err) {
      Log.error(`Failed to run onBuildComplete from ${adapterMod.name}`)
      throw err
    }
  }
}

async function getSharedNodeAssets({
  dir,
  bundler,
  distDir,
  repoRoot,
  outputFileTracingRoot,
  requiredServerFiles,
  hasInstrumentationHook,
  config,
  syntheticSymlinks,
}: {
  dir: string
  bundler: Bundler
  distDir: string
  repoRoot: string
  outputFileTracingRoot: string
  requiredServerFiles: string[]
  hasInstrumentationHook: boolean
  config: NextConfigComplete
  syntheticSymlinks: SyntheticSymlinkManager
}) {
  const sharedNodeAssets: Record<string, string> = {}
  const sharedNodeAssetsHashes: Record<string, string> = {}
  const pagesSharedNodeAssets: Record<string, string> = {}
  const pagesSharedNodeAssetsHashes: Record<string, string> = {}
  const appPagesSharedNodeAssets: Record<string, string> = {}
  const appPagesSharedNodeAssetsHashes: Record<string, string> = {}
  // The required server files are only needed by route handlers, not by the
  // proxy.
  const routeSharedNodeAssets: Record<string, string> = {}
  const routeSharedNodeAssetsHashes: Record<string, string> = {}
  const salt = config.outputHashSalt || ''

  const moduleTypes = ['app-page', 'pages'] as const

  for (const type of moduleTypes) {
    const currentDependencies: string[] = []
    const modulePath = require.resolve(
      `next/dist/server/route-modules/${type}/module.compiled`
    )
    currentDependencies.push(modulePath)

    const contextDir = path.join(
      path.dirname(modulePath),
      'vendored',
      'contexts'
    )

    for (const item of await fs.readdir(contextDir)) {
      if (item.match(/\.(mjs|cjs|js)$/)) {
        currentDependencies.push(path.join(contextDir, item))
      }
    }

    for (const dependencyPath of currentDependencies) {
      const rootRelativeFilePath = path.relative(repoRoot, dependencyPath)

      if (type === 'pages') {
        await pushAsset(
          pagesSharedNodeAssets,
          pagesSharedNodeAssetsHashes,
          rootRelativeFilePath,
          path.join(repoRoot, rootRelativeFilePath),
          bundler,
          salt
        )
      } else {
        await pushAsset(
          appPagesSharedNodeAssets,
          appPagesSharedNodeAssetsHashes,
          rootRelativeFilePath,
          path.join(repoRoot, rootRelativeFilePath),
          bundler,
          salt
        )
      }
    }
  }

  // add "next/setup-node-env" stub so it can be required top-level
  // TODO: should we make this always available without adapters
  const setupNodeStubPath = path.join(
    path.dirname(require.resolve('next/package.json')),
    'setup-node-env.js'
  )
  await pushAsset(
    sharedNodeAssets,
    sharedNodeAssetsHashes,
    path.relative(repoRoot, setupNodeStubPath),
    require.resolve('next/dist/build/adapter/setup-node-env.external'),
    bundler,
    salt
  )

  // Turbopack traces these itself, they are listed in the nft.json files.
  if (bundler !== Bundler.Turbopack) {
    const { nodeFileTrace } =
      require('next/dist/compiled/@vercel/nft') as typeof import('next/dist/compiled/@vercel/nft')
    const { makeIgnoreFn } =
      require('../collect-build-traces') as typeof import('../collect-build-traces')

    const sharedTraceIgnores = [
      '**/next/dist/compiled/next-server/**/*.dev.js',
      '**/next/dist/compiled/webpack/*',
      '**/node_modules/webpack5/**/*',
      '**/next/dist/server/lib/route-resolver*',
      'next/dist/compiled/semver/semver/**/*.js',
      '**/node_modules/react{,-dom,-dom-server-turbopack}/**/*.development.js',
      '**/*.d.ts',
      '**/*.map',
      '**/next/dist/pages/**/*',
      '**/node_modules/sharp/**/*',
      '**/@img/sharp-libvips*/**/*',
      '**/next/dist/compiled/edge-runtime/**/*',
      '**/next/dist/server/web/sandbox/**/*',
      '**/next/dist/server/post-process.js',
    ]
    const sharedIgnoreFn = makeIgnoreFn(
      outputFileTracingRoot,
      sharedTraceIgnores
    )

    // The require hook redirects shared-runtime imports from external packages
    // to the Pages vendored contexts. Those contexts load module.compiled, whose
    // runtime dependency is selected dynamically. Turbopack includes this via
    // `Project::pages_traced_modules`; trace the Webpack runtime here.
    const pagesRuntimePath = require.resolve(
      'next/dist/compiled/next-server/pages.runtime.prod.js'
    )
    const pagesRuntimeTrace = await nodeFileTrace([pagesRuntimePath], {
      base: outputFileTracingRoot,
      ignore: sharedIgnoreFn,
      moduleSyncCatchall: true,
    })
    pagesRuntimeTrace.esmFileList.forEach((item) =>
      pagesRuntimeTrace.fileList.add(item)
    )

    for (const tracingRootRelativeFilePath of pagesRuntimeTrace.fileList) {
      const absoluteFilePath = path.join(
        outputFileTracingRoot,
        tracingRootRelativeFilePath
      )
      await pushAsset(
        pagesSharedNodeAssets,
        pagesSharedNodeAssetsHashes,
        path.relative(repoRoot, absoluteFilePath),
        absoluteFilePath,
        bundler,
        salt
      )
    }

    // These are modules that are necessary for bootstrapping node env
    const necessaryNodeDependencies = [
      require.resolve('next/dist/server/node-environment'),
      require.resolve('next/dist/server/require-hook'),
      require.resolve('next/dist/server/node-polyfill-crypto'),
      // Nothing references these, the require hook resolves them at runtime.
      // Turbopack traces them via `Project::pages_traced_modules`.
      ...Object.values(defaultOverrides).filter((item) => path.extname(item)),
    ]

    const { cacheHandler, cacheHandlers } = config
    // ensure we trace any dependencies needed for a custom incremental cache handler
    if (cacheHandler) {
      const resolvedPath = resolveCacheHandlerPathToFilesystem(cacheHandler)
      necessaryNodeDependencies.push(
        require.resolve(
          path.isAbsolute(resolvedPath)
            ? resolvedPath
            : path.join(dir, resolvedPath)
        )
      )
    }
    if (cacheHandlers) {
      for (const handlerPath of Object.values(cacheHandlers)) {
        if (handlerPath) {
          const resolvedPath = resolveCacheHandlerPathToFilesystem(handlerPath)
          necessaryNodeDependencies.push(
            require.resolve(
              path.isAbsolute(resolvedPath)
                ? resolvedPath
                : path.join(dir, resolvedPath)
            )
          )
        }
      }
    }

    const { fileList, esmFileList } = await nodeFileTrace(
      necessaryNodeDependencies,
      {
        base: outputFileTracingRoot,
        ignore: sharedIgnoreFn,
        moduleSyncCatchall: true,
      }
    )
    esmFileList.forEach((item) => fileList.add(item))

    for (const tracingRootRelativeFilePath of fileList) {
      // nodeFileTrace returns paths relative to `base` (outputFileTracingRoot),
      // so resolve to an absolute path and re-relativize against repoRoot, which
      // is the root all adapter output keys/source paths are based on.
      const absoluteFilePath = path.join(
        outputFileTracingRoot,
        tracingRootRelativeFilePath
      )
      await pushAsset(
        sharedNodeAssets,
        sharedNodeAssetsHashes,
        path.relative(repoRoot, absoluteFilePath),
        absoluteFilePath,
        bundler,
        salt
      )
    }
  }

  if (hasInstrumentationHook) {
    const { entryHash: instrumentationEntryHash } = await loadNFT(
      sharedNodeAssets,
      sharedNodeAssetsHashes,
      repoRoot,
      path.join(distDir, 'server', 'instrumentation.js.nft.json'),
      syntheticSymlinks,
      salt
    )

    const fileOutputPath = path.relative(
      repoRoot,
      path.join(distDir, 'server', 'instrumentation.js')
    )
    await pushAsset(
      sharedNodeAssets,
      sharedNodeAssetsHashes,
      fileOutputPath,
      path.join(distDir, 'server', 'instrumentation.js'),
      bundler,
      salt,
      instrumentationEntryHash
    )
  }

  // The distDir `package.json` marks `.next/server/**` as CommonJS, so every
  // Node.js output needs it, including the proxy.
  const distDirPackageJsonPath = path.join(distDir, 'package.json')
  await pushAsset(
    sharedNodeAssets,
    sharedNodeAssetsHashes,
    path.relative(repoRoot, distDirPackageJsonPath),
    distDirPackageJsonPath,
    bundler,
    salt
  )

  // Run after hasInstrumentationHook, which inserts the NFT-provided file hash for .next/server/instrumentation.js
  for (const file of requiredServerFiles) {
    const filePath = path.join(dir, file)
    const fileOutputPath = path.relative(repoRoot, filePath)
    // Already a shared asset (e.g. instrumentation, distDir package.json).
    if (fileOutputPath in sharedNodeAssets) continue
    await pushAsset(
      routeSharedNodeAssets,
      routeSharedNodeAssetsHashes,
      fileOutputPath,
      filePath,
      bundler,
      salt
    )
  }

  return {
    sharedNodeAssets,
    sharedNodeAssetsHashes,
    pagesSharedNodeAssets,
    pagesSharedNodeAssetsHashes,
    appPagesSharedNodeAssets,
    appPagesSharedNodeAssetsHashes,
    routeSharedNodeAssets,
    routeSharedNodeAssetsHashes,
  }
}

async function pushAsset(
  assets: Record<string, string>,
  assetsHashes: Record<string, string>,
  targetFilePath: string,
  sourceFilePath: string,
  bundler: Bundler,
  salt: string,
  hashOverride?: string
) {
  if (!(targetFilePath in assets)) {
    assets[targetFilePath] = sourceFilePath
    if (bundler === Bundler.Turbopack) {
      assetsHashes[targetFilePath] =
        hashOverride ?? (await hashFile(salt, sourceFilePath))
    }
  }
}

async function loadNFT(
  assets: Record<string, string>,
  assetsHashes: Record<string, string>,
  repoRoot: string,
  traceFilePath: string,
  syntheticSymlinks: SyntheticSymlinkManager,
  salt: string
): Promise<{ entryHash?: string }> {
  const nft = JSON.parse(await fs.readFile(traceFilePath, 'utf8')) as NftJson

  for (const entry of mapNftFileEntries(nft, traceFilePath, repoRoot)) {
    let source = entry.source
    let hash = entry.hash

    if (entry.symlinkCrossesRoot) {
      if (entry.symlinkTarget === undefined) {
        throw new InvariantError(
          `Expected cross-root symlink ${JSON.stringify(entry.destination)} to have a target`
        )
      }
      const linkTarget =
        path.relative(path.dirname(entry.destination), entry.symlinkTarget) ||
        '.'
      hash = hashLinkTarget(salt, linkTarget)
      source = syntheticSymlinks.createLink(entry.source, linkTarget, hash)
    }

    assets[entry.destination] = source
    if (hash) {
      assetsHashes[entry.destination] = hash
    }
  }
  return { entryHash: nft.entryHash }
}

async function hashFile(salt: string, filePath: string): Promise<string> {
  try {
    // Try symlink first, since readFile just transparently resolves those (or fails if it's a
    // directory symlink).
    const linkTarget = await fs.readlink(filePath)
    return hashLinkTarget(salt, linkTarget)
  } catch (e: any) {
    if (e.code === 'EINVAL') {
      // Not a symlink
      const hash = crypto.createHash('sha256')
      hash.update(salt)
      hash.update('file:')
      hash.update(await fs.readFile(filePath))
      return hash.digest('hex')
    } else {
      throw e
    }
  }
}

function hashLinkTarget(salt: string, linkTarget: string): string {
  const hash = crypto.createHash('sha256')
  hash.update(salt)
  hash.update('link')
  hash.update(linkTarget)
  return hash.digest('hex')
}
