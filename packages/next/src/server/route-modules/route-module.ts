import '../../build/adapter/setup-node-env.external'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type {
  InstrumentationOnRequestError,
  RequestErrorContext,
} from '../instrumentation/types'
import type { ParsedUrlQuery } from 'node:querystring'
import type { UrlWithParsedQuery } from 'node:url'
import type {
  ManifestRewriteRoute,
  PrerenderManifest,
  PrerenderManifestRuntime,
  PreviewPropsManifest,
  RequiredServerFilesManifest,
} from '../../build'
import type { DevRoutesManifest } from '../lib/router-utils/setup-dev-bundler'
import type { RouteDefinition } from '../route-definitions/route-definition'
import type { DeepReadonly } from '../../shared/lib/deep-readonly'
import {
  BUILD_ID_FILE,
  BUILD_MANIFEST,
  CLIENT_REFERENCE_MANIFEST,
  DYNAMIC_CSS_MANIFEST,
  NEXT_FONT_MANIFEST,
  PREFETCH_HINTS,
  PRERENDER_MANIFEST,
  PREVIEW_PROPS_MANIFEST,
  REACT_LOADABLE_MANIFEST,
  ROUTES_MANIFEST,
  SERVER_FILES_MANIFEST,
  SERVER_REFERENCE_MANIFEST,
  SUBRESOURCE_INTEGRITY_MANIFEST,
} from '../../shared/lib/constants'
import { parseReqUrl } from '../../lib/url'
import {
  normalizeLocalePath,
  type PathLocale,
} from '../../shared/lib/i18n/normalize-locale-path'
import { isDynamicRoute } from '../../shared/lib/router/utils'
import { removePathPrefix } from '../../shared/lib/router/utils/remove-path-prefix'
import { getServerUtils } from '../server-utils'
import { detectDomainLocale } from '../../shared/lib/i18n/detect-domain-locale'
import { getHostname } from '../../shared/lib/get-hostname'
import {
  checkIsOnDemandRevalidate,
  SYMBOL_PREVIEW_DATA,
  type __ApiPreviewProps,
} from '../api-utils'
import type { PreviewData } from '../../types'
import type { BuildManifest } from '../get-page-files'
import type {
  DynamicCssManifest,
  ReactLoadableManifest,
} from '../load-components'
import type { PrefetchHints } from '../../shared/lib/app-router-types'
import type { WaitUntil } from '../after/builtin-request-context'
import type { NextFontManifest } from '../../build/webpack/plugins/next-font-manifest-plugin'
import { normalizeDataPath } from '../../shared/lib/page-path/normalize-data-path'
import { pathHasPrefix } from '../../shared/lib/router/utils/path-has-prefix'
import {
  addRequestMeta,
  getRequestMeta,
  NEXT_REQUEST_META,
  type NextIncomingMessage,
} from '../request-meta'
import { patchSetHeaderWithCookieSupport } from '../lib/patch-set-header'
import { normalizePagePath } from '../../shared/lib/page-path/normalize-page-path'
import { getPrerenderManifestRoutePath } from '../../shared/lib/page-path/prerender-manifest-route-path'
import { isStaticMetadataRoute } from '../../lib/metadata/is-metadata-route'
import { IncrementalCache } from '../lib/incremental-cache'
import {
  initializeCacheHandlers,
  registerCustomCacheHandlers,
  setCacheHandler,
} from '../use-cache/handlers'
import { interopDefault } from '../app-render/interop-default'
import { RouteKind } from '../route-kind'
import {
  getResponseCacheOwner,
  type ResponseCacheOwner,
} from '../lib/route-cache-key'
import type { BaseNextRequest } from '../base-http'
import type { I18NConfig, NextConfigRuntime } from '../config-shared'
import ResponseCache, { type ResponseGenerator } from '../response-cache'
import { normalizeAppPath } from '../../shared/lib/router/utils/app-paths'
import {
  RouterServerContextSymbol,
  routerServerGlobal,
  type RouterServerContext,
} from '../lib/router-utils/router-server-context'
import { decodePathParams } from '../lib/router-utils/decode-path-params'
import { removeTrailingSlash } from '../../shared/lib/router/utils/remove-trailing-slash'
import { isInterceptionRouteRewrite } from '../../lib/is-interception-route-rewrite'
import { getTracer, SpanKind, type Span } from '../lib/trace/tracer'
import { BaseServerSpan, RouteModuleSpan } from '../lib/trace/constants'

/**
 * RouteModuleOptions is the options that are passed to the route module, other
 * route modules should extend this class to add specific options for their
 * route.
 */
export interface RouteModuleOptions<
  D extends RouteDefinition = RouteDefinition,
  U = unknown,
> {
  readonly definition: Readonly<D>
  readonly userland: Readonly<U>
  readonly distDir: string
  readonly relativeProjectDir: string
}

/**
 * Returned by `RouteModule.ensureInstrumentation` with `deferSpans`, and passed
 * to `RouteModule.traceRequest`.
 *
 * @internal
 */
export interface RequestInstrumentation {
  /**
   * When the request started, before registering `instrumentation.ts` (same
   * clock as the instrumentation lifecycle spans). The request span is
   * backdated to it.
   */
  startTime: number
  /**
   * Emits the lifecycle spans of `instrumentation.ts`. Only set for the request
   * that triggered registration; called inside the request span.
   */
  emitSpans?: () => void
}

/**
 * RouteHandlerContext is the base context for a route handler.
 */
export interface RouteModuleHandleContext {
  /**
   * Any matched parameters for the request. This is only defined for dynamic
   * routes.
   */
  params: Record<string, string | string[] | undefined> | undefined
}

const dynamicImportEsmDefault = (id: string) =>
  import(/* webpackIgnore: true */ /* turbopackIgnore: true */ id).then(
    (mod) => mod.default || mod
  )

let isInstrumentationRegistered = false
let cachedInstallProcessErrorHandlers:
  | typeof import('../node-environment-extensions/process-error-handlers').installProcessErrorHandlers
  | undefined
let cachedNodeFs: typeof import('../lib/node-fs-methods').nodeFs | undefined

// Matches query strings whose `parseReqUrl` + `formatUrl` (`URLSearchParams`)
// round-trip is a no-op (strictly non-empty `k=v` pairs with characters
// left unencoded by `URLSearchParams.prototype.toString()`).
const CANONICAL_SIMPLE_QUERY_RE =
  /^[A-Za-z0-9\-_.*]+=[A-Za-z0-9\-_.*]*(?:&[A-Za-z0-9\-_.*]+=[A-Za-z0-9\-_.*]*)*$/

function isCanonicalSimpleQuery(
  search: string,
  query: ParsedUrlQuery
): boolean {
  if (search.length <= 1 || search.charCodeAt(0) !== 63 /* '?' */) {
    return false
  }
  const qs = search.slice(1)
  if (!CANONICAL_SIMPLE_QUERY_RE.test(qs)) {
    return false
  }
  // Confirm JS object key iteration order (integer keys, duplicate keys)
  // produces the exact same serialization as `querystring.stringify` in `formatUrl`.
  let rebuilt = ''
  for (const key in query) {
    const val = query[key]
    if (typeof val !== 'string') return false
    rebuilt = rebuilt ? `${rebuilt}&${key}=${val}` : `${key}=${val}`
  }
  return rebuilt === qs
}

function decodeStaticResolvedPathname(normalized: string): string {
  let resolved = normalized === '/index' ? '/' : normalized
  try {
    resolved = decodePathParams(resolved)
  } catch (_) {}
  return removeTrailingSlash(resolved)
}

function tryParseSimpleRelativeUrl(url: string): UrlWithParsedQuery | null {
  // Fast path for clean relative ASCII URLs (with or without simple query
  // params like `?nxtPid=42` or `?foo=bar`) avoiding node:url parse().
  if (url.length === 0 || url.charCodeAt(0) !== 47 /* '/' */) {
    return null
  }
  let qIdx = -1
  for (let i = 1; i < url.length; i++) {
    const ch = url.charCodeAt(i)
    if (ch === 63 /* '?' */) {
      if (qIdx === -1) {
        qIdx = i
        continue
      }
      return null
    }
    if (
      ch <= 32 ||
      ch >= 127 ||
      ch === 34 /* '"' */ ||
      ch === 35 /* '#' */ ||
      ch === 37 /* '%' */ ||
      ch === 60 /* '<' */ ||
      ch === 62 /* '>' */ ||
      ch === 92 /* '\\' */ ||
      (qIdx === -1
        ? (ch === 47 /* '/' */ && url.charCodeAt(i - 1) === 47) ||
          (ch === 46 /* '.' */ && url.charCodeAt(i - 1) === 47) ||
          ch === 94 /* '^' */ ||
          ch === 96 /* '`' */ ||
          ch === 123 /* '{' */ ||
          ch === 125 /* '}' */
        : ch === 39 /* "'" */ || ch === 43) /* '+' */
    ) {
      return null
    }
  }
  if (qIdx === -1) {
    return {
      auth: '',
      hash: '',
      host: '',
      hostname: '',
      href: url,
      path: url,
      pathname: url,
      port: '',
      protocol: '',
      query: {},
      search: '',
      slashes: null,
    }
  }
  const pathname = url.slice(0, qIdx)
  const search = url.slice(qIdx)
  const query: ParsedUrlQuery = {}
  const qs = search.slice(1)
  if (qs.length === 0) {
    // Fall back to `parseReqUrl` so bare trailing `?` strips `search` from
    // `href` and lets `normalizeCdnUrl` strip it from `req.url`.
    return null
  }
  if (qs.length > 0) {
    let start = 0
    while (start <= qs.length) {
      let amp = qs.indexOf('&', start)
      if (amp === -1) amp = qs.length
      if (amp > start) {
        const eq = qs.indexOf('=', start)
        let key: string
        let val: string
        if (eq === -1 || eq > amp) {
          key = qs.slice(start, amp)
          val = ''
        } else {
          key = qs.slice(start, eq)
          val = qs.slice(eq + 1, amp)
        }
        if (
          key === '__proto__' ||
          key === 'constructor' ||
          key === 'prototype'
        ) {
          return null
        }
        const existing = Object.prototype.hasOwnProperty.call(query, key)
          ? query[key]
          : undefined
        if (existing === undefined) {
          query[key] = val
        } else if (Array.isArray(existing)) {
          existing.push(val)
        } else {
          query[key] = [existing, val]
        }
      }
      if (amp === qs.length) break
      start = amp + 1
    }
  }
  return {
    auth: '',
    hash: '',
    host: '',
    hostname: '',
    href: url,
    path: pathname,
    pathname,
    port: '',
    protocol: '',
    query,
    search,
    slashes: null,
  }
}

/**
 * RouteModule is the base class for all route modules. This class should be
 * extended by all route modules.
 */
export abstract class RouteModule<
  D extends RouteDefinition = RouteDefinition,
  U = unknown,
> {
  /**
   * The userland module. This is the module that is exported from the user's
   * code. Exposed as a getter so subclasses can override with lazy loading.
   */
  protected _userland: Readonly<U>

  get userland(): Readonly<U> {
    return this._userland
  }

  /**
   * The definition of the route.
   */
  public readonly definition: Readonly<D>

  /** The canonical source identity shared by cache reads, writes, and metadata. */
  public readonly cacheOwner: ResponseCacheOwner

  /**
   * The shared modules that are exposed and required for the route module.
   */
  public static readonly sharedModules: any

  public isDev: boolean
  public distDir: string
  public relativeProjectDir: string
  public incrementCache?: IncrementalCache
  public responseCache?: ResponseCache

  private cachedDefaultProjectDir?: { cwd: string; rel: string; value: string }
  private cachedCustomCacheHandler?: {
    spec: string | undefined
    handler: ConstructorParameters<
      typeof IncrementalCache
    >[0]['CurCacheHandler']
  }
  private customCacheHandlersReady = false
  private cachedManifests?: {
    key: string
    value: ReturnType<RouteModule['loadManifests']>
  }
  private cachedServerUtils?: {
    normalizedSrcPage: string
    routesManifest: DeepReadonly<DevRoutesManifest>
    isPagesRoute: boolean
    pageIsDynamic: boolean
    trailingSlash: boolean
    value: ReturnType<typeof getServerUtils>
  }
  private cachedStaticPageMeta?: {
    srcPage: string
    pageIsDynamic: boolean
    normalizedSrcPage: string
    staticResolvedPathname: string
  }

  constructor({
    userland,
    definition,
    distDir,
    relativeProjectDir,
  }: RouteModuleOptions<D, U>) {
    this._userland = userland
    this.definition = definition
    this.cacheOwner = getResponseCacheOwner(definition)
    this.isDev = !!process.env.__NEXT_DEV_SERVER
    this.distDir = distDir
    this.relativeProjectDir = relativeProjectDir
  }

  private getRouterServerContext(
    req: NextIncomingMessage
  ): RouterServerContext[string] | undefined {
    const meta = (req as NextIncomingMessage)[NEXT_REQUEST_META]
    const hostname = meta?.hostname
    const revalidate = meta?.revalidate
    const render404 = meta?.render404
    const relativeProjectDir =
      meta?.relativeProjectDir || this.relativeProjectDir
    const routerServerContext =
      routerServerGlobal[RouterServerContextSymbol]?.[relativeProjectDir]

    if (
      hostname === undefined &&
      revalidate === undefined &&
      render404 === undefined
    ) {
      return routerServerContext
    }

    return {
      ...routerServerContext,
      ...(hostname !== undefined ? { hostname } : {}),
      ...(revalidate !== undefined ? { revalidate } : {}),
      ...(render404 !== undefined ? { render404 } : {}),
    }
  }

  public getAssetPrefixForRender(
    routerServerContext: RouterServerContext[string] | undefined,
    configuredAssetPrefix: string
  ): string {
    // A running NextServer owns overrides from app.setAssetPrefix().
    if (routerServerContext && routerServerContext.getAssetPrefix) {
      return routerServerContext.getAssetPrefix()
    }
    // Direct route invocations use the configured prefix.
    return configuredAssetPrefix
  }

  public normalizeUrl(
    _req: IncomingMessage | BaseNextRequest,
    _parsedUrl: UrlWithParsedQuery
  ) {}

  public async instrumentationOnRequestError(
    req: IncomingMessage | BaseNextRequest,
    ...args: Parameters<InstrumentationOnRequestError>
  ) {
    if (process.env.NEXT_RUNTIME === 'edge') {
      const { getEdgeInstrumentationModule } = await import('../web/globals')
      const instrumentation = await getEdgeInstrumentationModule()

      if (instrumentation) {
        await instrumentation.onRequestError?.(...args)
      }
    } else {
      const { join } = require('node:path') as typeof import('node:path')
      const absoluteProjectDir = join(
        /* turbopackIgnore: true */
        process.cwd(),
        getRequestMeta(req, 'relativeProjectDir') || this.relativeProjectDir
      )

      const { instrumentationOnRequestError } =
        await import('../lib/router-utils/instrumentation-globals.external.js')

      return instrumentationOnRequestError(
        absoluteProjectDir,
        this.distDir,
        ...args
      )
    }
  }

  private loadManifests(
    srcPage: string,
    projectDir?: string
  ): {
    buildId: string
    buildManifest: BuildManifest
    fallbackBuildManifest: BuildManifest
    routesManifest: DeepReadonly<DevRoutesManifest>
    nextFontManifest: DeepReadonly<NextFontManifest>
    prerenderManifest: DeepReadonly<PrerenderManifestRuntime>
    serverFilesManifest: DeepReadonly<RequiredServerFilesManifest> | undefined
    reactLoadableManifest: DeepReadonly<ReactLoadableManifest>
    subresourceIntegrityManifest:
      | DeepReadonly<Record<string, string>>
      | undefined
    clientReferenceManifest: any
    serverActionsManifest: any
    dynamicCssManifest: DeepReadonly<DynamicCssManifest> | undefined
    prefetchHintsManifest:
      | DeepReadonly<Record<string, PrefetchHints>>
      | undefined
    interceptionRoutePatterns: RegExp[]
    previewProps: __ApiPreviewProps
  } {
    const cacheKey = !this.isDev
      ? `${srcPage}\0${projectDir ?? ''}\0${this.distDir}`
      : undefined
    if (cacheKey !== undefined && this.cachedManifests?.key === cacheKey) {
      return this.cachedManifests.value
    }

    let result
    if (process.env.NEXT_RUNTIME === 'edge') {
      const { getEdgePreviewProps } =
        require('../web/get-edge-preview-props') as typeof import('../web/get-edge-preview-props')

      const maybeJSONParse = (str?: string) =>
        str ? JSON.parse(str) : undefined

      const interceptionRouteRewrites: ManifestRewriteRoute[] =
        maybeJSONParse(self.__INTERCEPTION_ROUTE_REWRITE_MANIFEST) ?? []

      result = {
        buildId: process.env.__NEXT_BUILD_ID || '',
        // TODO(as-any): pre-existing cast, not yet reviewed
        // eslint-disable-next-line @next/internal/no-as-any
        buildManifest: self.__BUILD_MANIFEST as any,
        fallbackBuildManifest: {} as BuildManifest,
        reactLoadableManifest: maybeJSONParse(self.__REACT_LOADABLE_MANIFEST),
        nextFontManifest: maybeJSONParse(self.__NEXT_FONT_MANIFEST),
        prerenderManifest: {
          routes: {},
          dynamicRoutes: {},
          notFoundRoutes: [],
          version: 4,
        } as const,
        previewProps: getEdgePreviewProps(),
        routesManifest: {
          version: 4,
          caseSensitive: Boolean(process.env.__NEXT_CASE_SENSITIVE_ROUTES),
          basePath: process.env.__NEXT_BASE_PATH || '',
          // TODO(as-any): pre-existing cast, not yet reviewed
          // eslint-disable-next-line @next/internal/no-as-any
          rewrites: (process.env.__NEXT_REWRITES as any) || {
            beforeFiles: [],
            afterFiles: [],
            fallback: [],
          },
          redirects: [],
          headers: [],
          onMatchHeaders: [],
          i18n:
            // TODO(as-any): pre-existing cast, not yet reviewed
            // eslint-disable-next-line @next/internal/no-as-any
            (process.env.__NEXT_I18N_CONFIG as any as I18NConfig) || undefined,
          skipProxyUrlNormalize: Boolean(
            process.env.__NEXT_NO_MIDDLEWARE_URL_NORMALIZE
          ),
        },
        serverFilesManifest: self.__SERVER_FILES_MANIFEST,
        clientReferenceManifest: self.__RSC_MANIFEST?.[srcPage],
        serverActionsManifest: maybeJSONParse(self.__RSC_SERVER_MANIFEST),
        subresourceIntegrityManifest: maybeJSONParse(
          self.__SUBRESOURCE_INTEGRITY_MANIFEST
        ),
        dynamicCssManifest: maybeJSONParse(self.__DYNAMIC_CSS_MANIFEST),
        // Edge pages are always dynamic so prefetch inlining hints
        // don't apply. The runtime handles missing hints gracefully.
        prefetchHintsManifest: undefined,
        interceptionRoutePatterns: interceptionRouteRewrites.map(
          (rewrite) => new RegExp(rewrite.regex)
        ),
      }
    } else {
      if (!projectDir) {
        throw new Error('Invariant: projectDir is required for node runtime')
      }
      const { loadManifestFromRelativePath, evalManifestFromRelativePath } =
        require('../load-manifest.external') as typeof import('../load-manifest.external')
      const normalizedPagePath = normalizePagePath(srcPage)

      const router =
        this.definition.kind === RouteKind.PAGES ||
        this.definition.kind === RouteKind.PAGES_API
          ? 'pages'
          : 'app'
      const isAppRoute = this.definition.kind === RouteKind.APP_ROUTE

      const [
        routesManifest,
        prerenderManifest,
        previewProps,
        buildManifest,
        fallbackBuildManifest,
        reactLoadableManifest,
        nextFontManifest,
        clientReferenceManifest,
        serverActionsManifest,
        subresourceIntegrityManifest,
        serverFilesManifest,
        buildId,
        dynamicCssManifest,
        prefetchHintsManifest,
      ] = [
        loadManifestFromRelativePath<DevRoutesManifest>({
          projectDir,
          distDir: this.distDir,
          manifest: ROUTES_MANIFEST,
          shouldCache: !this.isDev,
        }),
        loadManifestFromRelativePath<
          PrerenderManifest | PrerenderManifestRuntime
        >({
          projectDir,
          distDir: this.distDir,
          manifest: this.isDev
            ? PRERENDER_MANIFEST
            : `server/${getPrerenderManifestRoutePath(
                router,
                // A Pages Router route's manifest is named after
                // `normalizePagePath(route)`, and `definition.pathname` is the
                // route.
                router === 'app'
                  ? srcPage
                  : normalizePagePath(this.definition.pathname)
              )}`,
          shouldCache: !this.isDev,
        }),
        loadManifestFromRelativePath<PreviewPropsManifest>({
          projectDir,
          distDir: this.distDir,
          manifest: `server/${PREVIEW_PROPS_MANIFEST}`,
          shouldCache: !this.isDev,
        }),
        isAppRoute
          ? ({} as BuildManifest)
          : loadManifestFromRelativePath<BuildManifest>({
              projectDir,
              distDir: this.distDir,
              manifest: BUILD_MANIFEST,
              shouldCache: !this.isDev,
            }),
        !isAppRoute && srcPage === '/_error'
          ? (loadManifestFromRelativePath<BuildManifest>({
              projectDir,
              distDir: this.distDir,
              manifest: `fallback-${BUILD_MANIFEST}`,
              shouldCache: !this.isDev,
              handleMissing: true,
              // TODO this cast is unsafe
            }) ?? ({} as BuildManifest))
          : // TODO this cast is unsafe
            ({} as BuildManifest),
        isAppRoute
          ? ({} satisfies ReactLoadableManifest)
          : (loadManifestFromRelativePath<ReactLoadableManifest>({
              projectDir,
              distDir: this.distDir,
              manifest: process.env.TURBOPACK
                ? `server/${router === 'app' ? 'app' : 'pages'}${normalizedPagePath}/${REACT_LOADABLE_MANIFEST}`
                : REACT_LOADABLE_MANIFEST,
              handleMissing: true,
              shouldCache: !this.isDev,
            }) ?? ({} satisfies ReactLoadableManifest)),
        isAppRoute
          ? ({} as NextFontManifest)
          : loadManifestFromRelativePath<NextFontManifest>({
              projectDir,
              distDir: this.distDir,
              manifest: `server/${NEXT_FONT_MANIFEST}.json`,
              shouldCache: !this.isDev,
            }),
        router === 'app' && !isStaticMetadataRoute(srcPage)
          ? evalManifestFromRelativePath<{
              __RSC_MANIFEST?: Record<string, unknown>
            }>({
              distDir: this.distDir,
              projectDir,
              handleMissing: true,
              manifest: `server/app${srcPage.replace(/%5F/g, '_') + '_' + CLIENT_REFERENCE_MANIFEST}.js`,
              shouldCache: !this.isDev,
            })
          : undefined,
        router === 'app'
          ? loadManifestFromRelativePath({
              distDir: this.distDir,
              projectDir,
              manifest: `server/${SERVER_REFERENCE_MANIFEST}.json`,
              handleMissing: true,
              shouldCache: !this.isDev,
            })
          : {},
        isAppRoute
          ? undefined
          : loadManifestFromRelativePath<Record<string, string>>({
              projectDir,
              distDir: this.distDir,
              manifest: `server/${SUBRESOURCE_INTEGRITY_MANIFEST}.json`,
              handleMissing: true,
              shouldCache: !this.isDev,
            }),
        this.isDev
          ? undefined
          : loadManifestFromRelativePath<RequiredServerFilesManifest>({
              projectDir,
              distDir: this.distDir,
              shouldCache: true,
              manifest: `${SERVER_FILES_MANIFEST}.json`,
            }),
        this.isDev
          ? 'development'
          : loadManifestFromRelativePath({
              projectDir,
              distDir: this.distDir,
              manifest: BUILD_ID_FILE,
              skipParse: true,
              shouldCache: true,
            }),
        isAppRoute
          ? undefined
          : loadManifestFromRelativePath<DynamicCssManifest>({
              projectDir,
              distDir: this.distDir,
              manifest: DYNAMIC_CSS_MANIFEST,
              shouldCache: !this.isDev,
              handleMissing: true,
            }),
        router === 'app' && !isAppRoute
          ? loadManifestFromRelativePath<Record<string, PrefetchHints>>({
              projectDir,
              distDir: this.distDir,
              manifest: `server/${PREFETCH_HINTS}`,
              shouldCache: !this.isDev,
              handleMissing: true,
            })
          : undefined,
      ]

      result = {
        buildId,
        buildManifest,
        fallbackBuildManifest,
        routesManifest,
        nextFontManifest,
        prerenderManifest:
          prerenderManifest satisfies DeepReadonly<PrerenderManifestRuntime>,
        previewProps,
        serverFilesManifest,
        reactLoadableManifest,
        clientReferenceManifest:
          clientReferenceManifest?.__RSC_MANIFEST?.[
            srcPage.replace(/%5F/g, '_')
          ],
        serverActionsManifest,
        subresourceIntegrityManifest,
        dynamicCssManifest,
        prefetchHintsManifest,
        interceptionRoutePatterns: isAppRoute
          ? []
          : routesManifest.rewrites.beforeFiles
              .filter(isInterceptionRouteRewrite)
              .map((rewrite) => new RegExp(rewrite.regex)),
      }
    }

    if (cacheKey !== undefined) {
      this.cachedManifests = { key: cacheKey, value: result }
    }

    return result
  }

  public async loadCustomCacheHandlers(
    req: IncomingMessage | BaseNextRequest,
    nextConfig: NextConfigRuntime
  ) {
    if (this.customCacheHandlersReady) return
    if (process.env.NEXT_RUNTIME !== 'edge') {
      const { cacheMaxMemorySize, cacheHandlers } = nextConfig
      if (!cacheHandlers) {
        this.customCacheHandlersReady = true
        return
      }

      initializeCacheHandlers(cacheMaxMemorySize)
      await registerCustomCacheHandlers(async () => {
        for (const [kind, handler] of Object.entries(cacheHandlers)) {
          if (!handler) continue

          const { formatDynamicImportPath } =
            require('../../lib/format-dynamic-import-path') as typeof import('../../lib/format-dynamic-import-path')

          const { join } = require('node:path') as typeof import('node:path')
          const absoluteProjectDir = join(
            /* turbopackIgnore: true */
            process.cwd(),
            getRequestMeta(req, 'relativeProjectDir') || this.relativeProjectDir
          )

          setCacheHandler(
            kind,
            interopDefault(
              await dynamicImportEsmDefault(
                formatDynamicImportPath(
                  `${absoluteProjectDir}/${this.distDir}`,
                  handler
                )
              )
            )
          )
        }
      })
      this.customCacheHandlersReady = true
    }
  }

  /** @internal */
  public isIncrementalCacheReady(nextConfig: NextConfigRuntime): boolean {
    if (process.env.NEXT_RUNTIME === 'edge') return true
    const hasCustomHandler = Boolean(nextConfig.cacheHandler)
    const hasCustomHandlers = Boolean(nextConfig.cacheHandlers)
    if (
      hasCustomHandler &&
      this.cachedCustomCacheHandler?.spec !== nextConfig.cacheHandler
    ) {
      return false
    }
    if (hasCustomHandlers && !this.customCacheHandlersReady) {
      return false
    }
    return true
  }

  /** @internal */
  public createIncrementalCacheSync(
    req: IncomingMessage | BaseNextRequest,
    nextConfig: NextConfigRuntime,
    previewProps: DeepReadonly<__ApiPreviewProps>,
    prerenderManifest: DeepReadonly<PrerenderManifestRuntime>,
    isMinimalMode: boolean
  ): IncrementalCache {
    if (process.env.NEXT_RUNTIME === 'edge') {
      return (
        globalThis as typeof globalThis & {
          __incrementalCache: IncrementalCache
        }
      ).__incrementalCache
    } else {
      const CacheHandler =
        nextConfig.cacheHandler &&
        this.cachedCustomCacheHandler?.spec === nextConfig.cacheHandler
          ? this.cachedCustomCacheHandler.handler
          : undefined
      const relOverride = getRequestMeta(req, 'relativeProjectDir')
      let projectDir: string
      const rel = relOverride || this.relativeProjectDir
      const cwd = process.cwd()
      if (
        this.cachedDefaultProjectDir?.cwd === cwd &&
        this.cachedDefaultProjectDir.rel === rel
      ) {
        projectDir = this.cachedDefaultProjectDir.value
      } else {
        const { join } = require('node:path') as typeof import('node:path')
        projectDir = join(/* turbopackIgnore: true */ cwd, rel)
        this.cachedDefaultProjectDir = { cwd, rel, value: projectDir }
      }

      if (!cachedNodeFs) {
        cachedNodeFs = (
          require('../lib/node-fs-methods') as typeof import('../lib/node-fs-methods')
        ).nodeFs
      }

      const incrementalCache = new IncrementalCache({
        fs: cachedNodeFs,
        dev: this.isDev,
        requestHeaders: req.headers,
        allowedRevalidateHeaderKeys:
          nextConfig.experimental.allowedRevalidateHeaderKeys,
        minimalMode: isMinimalMode,
        serverDistDir: `${projectDir}/${this.distDir}/server`,
        fetchCacheKeyPrefix: nextConfig.experimental.fetchCacheKeyPrefix,
        maxMemoryCacheSize: nextConfig.cacheMaxMemorySize,
        flushToDisk: !isMinimalMode && nextConfig.experimental.isrFlushToDisk,
        previewProps,
        prerenderManifest,
        CurCacheHandler: CacheHandler,
        locales: nextConfig.i18n?.locales,
      })

      ;(
        globalThis as typeof globalThis & {
          __incrementalCache?: IncrementalCache
        }
      ).__incrementalCache = incrementalCache
      return incrementalCache
    }
  }

  public async getIncrementalCache(
    req: IncomingMessage | BaseNextRequest,
    nextConfig: NextConfigRuntime,
    previewProps: DeepReadonly<__ApiPreviewProps>,
    prerenderManifest: DeepReadonly<PrerenderManifestRuntime>,
    isMinimalMode: boolean
  ): Promise<IncrementalCache> {
    if (process.env.NEXT_RUNTIME === 'edge') {
      return (
        globalThis as typeof globalThis & {
          __incrementalCache: IncrementalCache
        }
      ).__incrementalCache
    } else {
      const { cacheHandler } = nextConfig

      if (
        cacheHandler &&
        this.cachedCustomCacheHandler?.spec !== cacheHandler
      ) {
        const { formatDynamicImportPath } =
          require('../../lib/format-dynamic-import-path') as typeof import('../../lib/format-dynamic-import-path')

        const handler = interopDefault(
          await dynamicImportEsmDefault(
            formatDynamicImportPath(this.distDir, cacheHandler)
          )
        )
        this.cachedCustomCacheHandler = { spec: cacheHandler, handler }
      }

      if (!this.customCacheHandlersReady) {
        await this.loadCustomCacheHandlers(req, nextConfig)
      }

      return this.createIncrementalCacheSync(
        req,
        nextConfig,
        previewProps,
        prerenderManifest,
        isMinimalMode
      )
    }
  }

  public async onRequestError(
    req: IncomingMessage | BaseNextRequest,
    err: unknown,
    errorContext: RequestErrorContext,
    silenceLog: boolean,
    routerServerContext?: RouterServerContext[string]
  ) {
    if (!silenceLog) {
      if (routerServerContext?.logErrorWithOriginalStack) {
        routerServerContext.logErrorWithOriginalStack(err, 'app-dir')
      } else {
        console.error(err)
      }
    }
    await this.instrumentationOnRequestError(
      req,
      err,
      {
        path: req.url || '/',
        headers: req.headers,
        method: req.method || 'GET',
      },
      errorContext
    )
  }

  /** A more lightweight version of `prepare()` for only retrieving the config on edge */
  public getNextConfigEdge(req: NextIncomingMessage): {
    nextConfig: NextConfigRuntime
    deploymentId: string
  } {
    if (process.env.NEXT_RUNTIME !== 'edge') {
      throw new Error(
        'Invariant: getNextConfigEdge must only be called in edge runtime'
      )
    }

    let serverFilesManifest = self.__SERVER_FILES_MANIFEST as
      | RequiredServerFilesManifest
      | undefined
    const routerServerContext = this.getRouterServerContext(req)
    const nextConfig =
      routerServerContext?.nextConfig || serverFilesManifest?.config

    if (!nextConfig) {
      throw new Error("Invariant: nextConfig couldn't be loaded")
    }

    let deploymentId
    if (nextConfig.experimental?.runtimeServerDeploymentId) {
      if (!process.env.NEXT_DEPLOYMENT_ID) {
        throw new Error(
          'process.env.NEXT_DEPLOYMENT_ID is missing but runtimeServerDeploymentId is enabled'
        )
      }
      deploymentId = process.env.NEXT_DEPLOYMENT_ID
    } else {
      deploymentId = nextConfig.deploymentId || ''
    }

    return { nextConfig, deploymentId }
  }

  /**
   * Runs a route handler that was invoked directly (e.g. by an adapter or a
   * deployment, without next-server) inside its request span
   * (`BaseServer.handleRequest`).
   *
   * The span is started before `fn` calls `prepare`, so everything done for
   * the request, including route module preparation, belongs to the request's
   * trace. When the handler is wrapped by next-server, which already started
   * the request span, `fn` runs inside that active span instead.
   *
   * Callers must await `ensureInstrumentation` before calling this: on the
   * first request, registering `instrumentation.ts` usually installs the
   * tracer provider, and a span started earlier would not be recorded. With
   * the `instrumentation` it returned, the request span is backdated to cover
   * registration, and the lifecycle spans of `instrumentation.ts` are children
   * of the request span when this request triggered registration.
   *
   * `fn` receives the request span and the request's root span: the span that
   * was active when the handler was invoked (next-server's request span, or a
   * platform-created HTTP span), or the request span itself when there is no
   * such span.
   *
   * `tracer` must be the caller's tracer: route modules are bundled with their
   * own copy of the tracer, whose root span bookkeeping (e.g.
   * `getRootSpanAttributes`) the caller can't see.
   *
   * @internal - only called by the Next.js build templates. Kept out of the
   * published type declarations, which can't reference the tracer's types.
   */
  public async traceRequest<T>(
    req: IncomingMessage,
    {
      tracer,
      spanName,
      httpTarget,
      instrumentation,
    }: {
      tracer: ReturnType<typeof getTracer>
      spanName: string
      httpTarget: string | undefined
      instrumentation: RequestInstrumentation | undefined
    },
    fn: (span: Span | undefined, rootSpan: Span | undefined) => Promise<T>
  ): Promise<T> {
    if (!tracer.isTracingActive()) {
      instrumentation?.emitSpans?.()
      return fn(undefined, undefined)
    }

    const activeSpan = tracer.getActiveScopeSpan()
    const isWrappedByNextServer = Boolean(
      this.getRouterServerContext(req)?.isWrappedByNextServer
    )

    // TODO: activeSpan code path is for when wrapped by
    // next-server can be removed when this is no longer used
    if (isWrappedByNextServer && activeSpan) {
      return fn(activeSpan, activeSpan)
    }

    return tracer.withPropagatedContext(
      req.headers,
      () =>
        tracer.trace(
          BaseServerSpan.handleRequest,
          {
            spanName,
            kind: SpanKind.SERVER,
            startTime: instrumentation?.startTime,
            attributes: {
              'http.method': req.method || 'GET',
              'http.target': httpTarget,
            },
          },
          (span) => {
            instrumentation?.emitSpans?.()
            return fn(span, activeSpan ?? span)
          }
        ),
      undefined,
      !isWrappedByNextServer
    )
  }

  public prepare(
    req: IncomingMessage | BaseNextRequest,
    res: ServerResponse | null,
    options: {
      srcPage: string
      multiZoneDraftMode?: boolean
    }
  ) {
    const tracer = getTracer()
    if (!tracer.isTracingActive()) {
      return this.prepareImpl(req, res, options)
    }
    return tracer.trace(
      RouteModuleSpan.prepare,
      { spanName: 'prepare route module' },
      () => this.prepareImpl(req, res, options)
    )
  }

  /**
   * Synchronous fast path for warm requests once instrumentation is registered
   * and tracing is inactive — avoids an async Promise/microtask hop per request.
   *
   * @internal
   */
  public prepareSync(
    req: IncomingMessage | BaseNextRequest,
    res: ServerResponse | null,
    options: {
      srcPage: string
      multiZoneDraftMode?: boolean
    }
  ) {
    const { absoluteProjectDir } = this.ensureInstrumentationSync(req)
    return this.prepareImplBody(req, res, options, absoluteProjectDir, false)
  }

  /**
   * Ultra-lean synchronous prepare path specifically for warm production App
   * Routes (non-edge, instrumentation ready, tracing inactive). Handles the
   * common clean request case with minimal allocations and falls back to
   * `prepareImplBody` for any non-trivial case (cookies, rewrites, basePath,
   * on-demand revalidation, middleware cookies, or non-simple URLs).
   *
   * @internal
   */
  public prepareAppRouteFast(
    req: IncomingMessage,
    res: ServerResponse,
    options: {
      srcPage: string
      multiZoneDraftMode?: boolean
    }
  ):
    | {
        buildId: string
        deploymentId: string
        params?: ParsedUrlQuery
        nextConfig: NextConfigRuntime
        parsedUrl: UrlWithParsedQuery
        originalPathname: string
        isDraftMode: boolean
        prerenderManifest: DeepReadonly<PrerenderManifestRuntime>
        routerServerContext?: RouterServerContext[string]
        isOnDemandRevalidate: boolean
        revalidateOnlyGenerated: boolean
        resolvedPathname: string
        clientReferenceManifest?: any
        serverActionsManifest?: any
        previewProps: __ApiPreviewProps
      }
    | undefined {
    if (process.env.NEXT_RUNTIME === 'edge') {
      return this.prepareSync(req, res, options)
    } else {
      const meta = (req as NextIncomingMessage)[NEXT_REQUEST_META]
      const headers = req.headers

      // Fall back to full prepareImplBody when cookies, middleware cookies,
      // on-demand revalidation headers, or x-nextjs-data headers are present.
      if (
        this.isDev ||
        meta?.middlewareCookie ||
        headers.cookie ||
        headers['x-prerender-revalidate'] ||
        headers['x-nextjs-data'] ||
        SYMBOL_PREVIEW_DATA in req
      ) {
        return this.prepareSync(req, res, options)
      }

      const { absoluteProjectDir } = this.ensureInstrumentationSync(req)
      const manifests = this.loadManifests(options.srcPage, absoluteProjectDir)
      const { routesManifest, previewProps, serverFilesManifest } = manifests

      if (
        routesManifest.basePath ||
        routesManifest.rewrites.beforeFiles?.length ||
        routesManifest.rewrites.afterFiles?.length ||
        routesManifest.rewrites.fallback?.length
      ) {
        return this.prepareImplBody(
          req,
          res,
          options,
          absoluteProjectDir,
          false
        )
      }

      const rawUrl = req.url || '/'
      const simpleParsed = tryParseSimpleRelativeUrl(rawUrl)
      if (
        !simpleParsed ||
        (simpleParsed.pathname &&
          simpleParsed.pathname.charCodeAt(1) === 95 /* '_' */ &&
          pathHasPrefix(simpleParsed.pathname, '/_next/data'))
      ) {
        return this.prepareImplBody(
          req,
          res,
          options,
          absoluteProjectDir,
          false
        )
      }

      const routerServerContext = this.getRouterServerContext(req)
      const nextConfig =
        routerServerContext?.nextConfig || serverFilesManifest?.config
      if (!nextConfig) {
        throw new Error("Invariant: nextConfig couldn't be loaded")
      }

      if (!meta?.initURL) {
        const protocol = headers['x-forwarded-proto']?.includes('https')
          ? 'https'
          : 'http'
        const host = serverFilesManifest?.config.experimental.trustHostHeader
          ? headers.host || 'localhost'
          : routerServerContext?.hostname || 'localhost'
        addRequestMeta(req, 'initURL', `${protocol}://${host}${rawUrl}`)
        addRequestMeta(req, 'initProtocol', protocol)
      }

      const hasInitialQuery = Boolean(
        simpleParsed.search && simpleParsed.search.length > 1
      )
      addRequestMeta(
        req,
        'initQuery',
        hasInitialQuery ? { ...simpleParsed.query } : {}
      )

      let pageMeta = this.cachedStaticPageMeta
      if (!pageMeta || pageMeta.srcPage !== options.srcPage) {
        const normalized = normalizeAppPath(options.srcPage)
        const dyn = isDynamicRoute(options.srcPage)
        const staticResolved = dyn
          ? ''
          : decodeStaticResolvedPathname(normalized)
        pageMeta = this.cachedStaticPageMeta = {
          srcPage: options.srcPage,
          pageIsDynamic: dyn,
          normalizedSrcPage: normalized,
          staticResolvedPathname: staticResolved,
        }
      }

      const pageIsDynamic = pageMeta.pageIsDynamic
      const normalizedSrcPage = pageMeta.normalizedSrcPage
      const originalPathname = simpleParsed.pathname || '/'

      let params: ParsedUrlQuery | undefined = meta?.params
      let resolvedPathname: string

      // Fall back to full prepareImplBody when meta.query, CDN-injected routing
      // query params (`nxtP...`, `nxtI...`, `nextInternalLocale`), or any query
      // string whose `normalizeCdnUrl` / `formatUrl` round-trip would alter
      // `req.url` (e.g. `?flag` -> `?flag=`, bare `?`, duplicate/reordered keys,
      // or characters percent-encoded by `querystring.stringify`) are present.
      const search = simpleParsed.search || ''
      if (
        meta?.query ||
        (search.length > 0 &&
          (rawUrl.includes('nxtP') ||
            rawUrl.includes('nxtI') ||
            rawUrl.includes('nextInternalLocale') ||
            !isCanonicalSimpleQuery(search, simpleParsed.query)))
      ) {
        return this.prepareImplBody(
          req,
          res,
          options,
          absoluteProjectDir,
          false
        )
      }

      if (!pageIsDynamic) {
        resolvedPathname = pageMeta.staticResolvedPathname
      } else {
        // Fall back for template paths containing `[` (require interpolation of req.url).
        if (originalPathname.includes('[')) {
          return this.prepareImplBody(
            req,
            res,
            options,
            absoluteProjectDir,
            false
          )
        }

        const trailingSlash = Boolean(process.env.__NEXT_TRAILING_SLASH)
        let serverUtils: ReturnType<typeof getServerUtils>
        if (
          this.cachedServerUtils &&
          this.cachedServerUtils.normalizedSrcPage === normalizedSrcPage &&
          this.cachedServerUtils.routesManifest === routesManifest &&
          !this.cachedServerUtils.isPagesRoute &&
          this.cachedServerUtils.pageIsDynamic &&
          this.cachedServerUtils.trailingSlash === trailingSlash
        ) {
          serverUtils = this.cachedServerUtils.value
        } else {
          serverUtils = getServerUtils({
            page: normalizedSrcPage,
            i18n: undefined,
            basePath: '',
            rewrites: routesManifest.rewrites,
            pageIsDynamic: true,
            trailingSlash,
            caseSensitive: Boolean(routesManifest.caseSensitive),
          })
          this.cachedServerUtils = {
            normalizedSrcPage,
            routesManifest,
            isPagesRoute: false,
            pageIsDynamic: true,
            trailingSlash,
            value: serverUtils,
          }
        }

        if (!params && serverUtils.dynamicRouteMatcher) {
          const paramsMatch = serverUtils.dynamicRouteMatcher(originalPathname)
          if (!paramsMatch) {
            return this.prepareImplBody(
              req,
              res,
              options,
              absoluteProjectDir,
              false
            )
          }
          const matched = serverUtils.normalizeDynamicRouteParams(
            paramsMatch,
            true
          )
          if (!matched.hasValidParams) {
            return this.prepareImplBody(
              req,
              res,
              options,
              absoluteProjectDir,
              false
            )
          }
          params = matched.params
        } else if (params) {
          const matched = serverUtils.normalizeDynamicRouteParams(params, true)
          if (!matched.hasValidParams) {
            return this.prepareImplBody(
              req,
              res,
              options,
              absoluteProjectDir,
              false
            )
          }
        }

        // Always interpolate dynamic params into normalizedSrcPage so pre-rewrite
        // pathnames or case differences never produce a mismatched ISR key.
        resolvedPathname = params
          ? serverUtils.interpolateDynamicPath(normalizedSrcPage, params)
          : normalizedSrcPage
        if (resolvedPathname === '/index') resolvedPathname = '/'
        if (resolvedPathname.includes('%')) {
          try {
            resolvedPathname = decodePathParams(resolvedPathname)
          } catch (_) {}
        }
        resolvedPathname = removeTrailingSlash(resolvedPathname)
      }

      const removeListeners = Boolean(
        nextConfig.experimental.removeUncaughtErrorAndRejectionListeners
      )
      if (!cachedInstallProcessErrorHandlers) {
        cachedInstallProcessErrorHandlers = (
          require('../node-environment-extensions/process-error-handlers') as typeof import('../node-environment-extensions/process-error-handlers')
        ).installProcessErrorHandlers
      }
      cachedInstallProcessErrorHandlers(removeListeners)

      let deploymentId: string
      if (nextConfig.experimental?.runtimeServerDeploymentId) {
        if (!process.env.NEXT_DEPLOYMENT_ID) {
          throw new Error(
            'process.env.NEXT_DEPLOYMENT_ID is missing but runtimeServerDeploymentId is enabled'
          )
        }
        deploymentId = process.env.NEXT_DEPLOYMENT_ID
      } else {
        deploymentId = nextConfig.deploymentId || ''
      }

      return {
        buildId: manifests.buildId,
        deploymentId,
        params,
        nextConfig: nextConfig as NextConfigRuntime,
        parsedUrl: simpleParsed,
        originalPathname,
        isDraftMode: false,
        prerenderManifest: manifests.prerenderManifest,
        routerServerContext,
        isOnDemandRevalidate: false,
        revalidateOnlyGenerated: false,
        resolvedPathname,
        clientReferenceManifest: manifests.clientReferenceManifest,
        serverActionsManifest: manifests.serverActionsManifest,
        previewProps,
      }
    }
  }

  /** @internal */
  public ensureInstrumentationSync(req: IncomingMessage | BaseNextRequest): {
    absoluteProjectDir: string | undefined
    instrumentation: RequestInstrumentation | undefined
  } {
    let absoluteProjectDir: string | undefined
    if (process.env.NEXT_RUNTIME !== 'edge') {
      const relativeProjectDirOverride = getRequestMeta(
        req,
        'relativeProjectDir'
      )
      const absoluteDistDir = getRequestMeta(req, 'distDir')
      if (!absoluteDistDir) {
        const rel = relativeProjectDirOverride || this.relativeProjectDir
        const cwd = process.cwd()
        if (
          this.cachedDefaultProjectDir?.cwd === cwd &&
          this.cachedDefaultProjectDir.rel === rel
        ) {
          absoluteProjectDir = this.cachedDefaultProjectDir.value
        } else {
          const { join } = require('node:path') as typeof import('node:path')
          absoluteProjectDir = join(/* turbopackIgnore: true */ cwd, rel)
          this.cachedDefaultProjectDir = { cwd, rel, value: absoluteProjectDir }
        }
      } else {
        const { join, relative } =
          require('node:path') as typeof import('node:path')
        absoluteProjectDir = join(
          /* turbopackIgnore: true */ process.cwd(),
          relativeProjectDirOverride || this.relativeProjectDir
        )
        this.distDir = relative(absoluteProjectDir, absoluteDistDir)
      }
    }
    return { absoluteProjectDir, instrumentation: undefined }
  }

  /** @internal */
  public isInstrumentationReady(): boolean {
    return isInstrumentationRegistered
  }

  /**
   * Makes sure `instrumentation.ts` is registered for the Node.js runtime.
   * Safe to call more than once per request. Returns the absolute project
   * directory (`undefined` in the edge runtime, which handles loading
   * instrumentation at the edge adapter level).
   *
   * With `deferSpans` (callers of `traceRequest`), it also returns the
   * `instrumentation` to pass to `traceRequest`: when this call triggered
   * registration, the lifecycle spans of `instrumentation.ts` are not emitted
   * yet but emitted inside the request span.
   *
   * @internal - called by `prepare` and by the Next.js build templates before
   * `traceRequest`.
   */
  public async ensureInstrumentation(
    req: IncomingMessage | BaseNextRequest,
    { deferSpans = false }: { deferSpans?: boolean } = {}
  ): Promise<{
    absoluteProjectDir: string | undefined
    instrumentation: RequestInstrumentation | undefined
  }> {
    let absoluteProjectDir: string | undefined
    const instrumentation: RequestInstrumentation | undefined = deferSpans
      ? { startTime: performance.timeOrigin + performance.now() }
      : undefined

    if (process.env.NEXT_RUNTIME !== 'edge') {
      const relativeProjectDirOverride = getRequestMeta(
        req,
        'relativeProjectDir'
      )
      const absoluteDistDir = getRequestMeta(req, 'distDir')

      if (!absoluteDistDir) {
        const rel = relativeProjectDirOverride || this.relativeProjectDir
        const cwd = process.cwd()
        if (
          this.cachedDefaultProjectDir?.cwd === cwd &&
          this.cachedDefaultProjectDir.rel === rel
        ) {
          absoluteProjectDir = this.cachedDefaultProjectDir.value
        } else {
          const { join } = require('node:path') as typeof import('node:path')
          absoluteProjectDir = join(
            /* turbopackIgnore: true */
            cwd,
            rel
          )
          this.cachedDefaultProjectDir = { cwd, rel, value: absoluteProjectDir }
        }
      } else {
        const { join, relative } =
          require('node:path') as typeof import('node:path')

        absoluteProjectDir = join(
          /* turbopackIgnore: true */
          process.cwd(),
          relativeProjectDirOverride || this.relativeProjectDir
        )

        this.distDir = relative(absoluteProjectDir, absoluteDistDir)
      }

      if (!isInstrumentationRegistered) {
        const {
          ensureInstrumentationRegistered,
          ensureInstrumentationRegisteredWithDeferredSpans,
        } =
          await import('../lib/router-utils/instrumentation-globals.external.js')
        // ensure instrumentation is registered and pass
        // onRequestError below. Awaited so any caller of `RouteModule.prepare`
        // that bypasses `BaseServer.handleRequest` (where this is also awaited
        // via `prepareImpl`) still observes the instrumentation hook completing
        // before the userland route handler runs.
        if (instrumentation) {
          instrumentation.emitSpans =
            await ensureInstrumentationRegisteredWithDeferredSpans(
              absoluteProjectDir,
              this.distDir
            )
        } else {
          await ensureInstrumentationRegistered(
            absoluteProjectDir,
            this.distDir
          )
        }
        if (process.env.NEXT_PHASE !== 'phase-production-build') {
          isInstrumentationRegistered = true
        }
      }
    }

    return { absoluteProjectDir, instrumentation }
  }

  private async prepareImpl(
    req: IncomingMessage | BaseNextRequest,
    res: ServerResponse | null,
    options: {
      srcPage: string
      multiZoneDraftMode?: boolean
    }
  ) {
    const { absoluteProjectDir } = isInstrumentationRegistered
      ? this.ensureInstrumentationSync(req)
      : await this.ensureInstrumentation(req)
    return this.prepareImplBody(
      req,
      res,
      options,
      absoluteProjectDir,
      getTracer().isTracingActive()
    )
  }

  private prepareImplBody(
    req: IncomingMessage | BaseNextRequest,
    res: ServerResponse | null,
    {
      srcPage,
      multiZoneDraftMode,
    }: {
      srcPage: string
      multiZoneDraftMode?: boolean
    },
    absoluteProjectDir: string | undefined,
    tracingActive: boolean
  ):
    | {
        buildId: string
        deploymentId: string
        clientAssetToken: string
        locale?: string
        locales?: readonly string[]
        defaultLocale?: string
        query: ParsedUrlQuery
        originalQuery: ParsedUrlQuery
        originalPathname: string
        params?: ParsedUrlQuery
        parsedUrl: UrlWithParsedQuery
        previewData: PreviewData
        pageIsDynamic: boolean
        isDraftMode: boolean
        resolvedPathname: string
        encodedResolvedPathname: string
        isNextDataRequest: boolean
        buildManifest: DeepReadonly<BuildManifest>
        fallbackBuildManifest: DeepReadonly<BuildManifest>
        nextFontManifest: DeepReadonly<NextFontManifest>
        serverFilesManifest:
          | DeepReadonly<RequiredServerFilesManifest>
          | undefined
        reactLoadableManifest: DeepReadonly<ReactLoadableManifest>
        routesManifest: DeepReadonly<DevRoutesManifest>
        prerenderManifest: DeepReadonly<PrerenderManifestRuntime>
        // we can't pull in the client reference type or it causes issues with
        // our pre-compiled types
        clientReferenceManifest?: any
        serverActionsManifest?: any
        dynamicCssManifest?: DeepReadonly<DynamicCssManifest>
        prefetchHintsManifest?: DeepReadonly<Record<string, PrefetchHints>>
        subresourceIntegrityManifest?: DeepReadonly<Record<string, string>>
        isOnDemandRevalidate: boolean
        revalidateOnlyGenerated: boolean
        nextConfig: NextConfigRuntime
        routerServerContext?: RouterServerContext[string]
        interceptionRoutePatterns: RegExp[]
        previewProps: __ApiPreviewProps
      }
    | undefined {
    if (
      process.env.NEXT_RUNTIME !== 'edge' &&
      res &&
      (this.definition.kind !== RouteKind.APP_ROUTE ||
        getRequestMeta(req, 'middlewareCookie'))
    ) {
      patchSetHeaderWithCookieSupport(req, res)
    }
    const manifests = tracingActive
      ? getTracer().trace(
          RouteModuleSpan.loadManifests,
          { spanName: 'load route manifests' },
          () => this.loadManifests(srcPage, absoluteProjectDir)
        )
      : this.loadManifests(srcPage, absoluteProjectDir)
    const { routesManifest, previewProps, serverFilesManifest } = manifests

    const { basePath, i18n, rewrites } = routesManifest

    const routerServerContext = this.getRouterServerContext(req)
    const nextConfig =
      routerServerContext?.nextConfig || serverFilesManifest?.config

    // Injected in base-server.ts
    const protocol = req.headers['x-forwarded-proto']?.includes('https')
      ? 'https'
      : 'http'

    // When there are hostname and port we build an absolute URL
    if (!getRequestMeta(req, 'initURL')) {
      const initUrl = serverFilesManifest?.config.experimental.trustHostHeader
        ? `${protocol}://${req.headers.host || 'localhost'}${req.url}`
        : `${protocol}://${routerServerContext?.hostname || 'localhost'}${req.url}`

      addRequestMeta(req, 'initURL', initUrl)
      addRequestMeta(req, 'initProtocol', protocol)
    }

    if (basePath) {
      req.url = removePathPrefix(req.url || '/', basePath)
    }

    const rawUrl = req.url || '/'
    const simpleParsed = tryParseSimpleRelativeUrl(rawUrl)
    const parsedUrl = simpleParsed ?? parseReqUrl(rawUrl)
    // if we couldn't parse the URL we can't continue
    if (!parsedUrl) {
      addRequestMeta(req, 'initQuery', {})
      return
    }
    const hasInitialQuery = simpleParsed
      ? Boolean(simpleParsed.search && simpleParsed.search.length > 1)
      : Object.keys(parsedUrl.query).length > 0
    addRequestMeta(
      req,
      'initQuery',
      hasInitialQuery ? { ...parsedUrl.query } : {}
    )
    let isNextDataRequest = false

    const parsedPathname = parsedUrl.pathname || '/'
    if (
      parsedPathname.charCodeAt(1) === 95 /* '_' */ &&
      pathHasPrefix(parsedPathname, '/_next/data')
    ) {
      isNextDataRequest = true
      parsedUrl.pathname = normalizeDataPath(parsedPathname)
    }
    this.normalizeUrl(req, parsedUrl)
    let originalPathname = parsedUrl.pathname || '/'
    const originalQuery = hasInitialQuery ? { ...parsedUrl.query } : {}

    let pageMeta = this.cachedStaticPageMeta
    if (!pageMeta || pageMeta.srcPage !== srcPage) {
      const normalized = normalizeAppPath(srcPage)
      const dyn = isDynamicRoute(srcPage)
      const staticResolved = dyn ? '' : decodeStaticResolvedPathname(normalized)
      pageMeta = this.cachedStaticPageMeta = {
        srcPage,
        pageIsDynamic: dyn,
        normalizedSrcPage: normalized,
        staticResolvedPathname: staticResolved,
      }
    }
    const pageIsDynamic = pageMeta.pageIsDynamic
    const normalizedSrcPage = pageMeta.normalizedSrcPage

    let localeResult: PathLocale | undefined
    let detectedLocale: string | undefined
    const isPagesRoute =
      this.definition.kind === RouteKind.PAGES ||
      this.definition.kind === RouteKind.PAGES_API

    // `i18n` is a Pages Router feature. App routes own their locale segment,
    // so their pathname must remain intact for dynamic param matching.
    if (i18n && isPagesRoute) {
      localeResult = normalizeLocalePath(
        parsedUrl.pathname || '/',
        i18n.locales
      )

      if (localeResult.detectedLocale) {
        req.url = `${localeResult.pathname}${parsedUrl.search}`
        originalPathname = localeResult.pathname

        if (!detectedLocale) {
          detectedLocale = localeResult.detectedLocale
        }
      }
    }

    const trailingSlash = Boolean(process.env.__NEXT_TRAILING_SLASH)
    let serverUtils: ReturnType<typeof getServerUtils>
    if (
      this.cachedServerUtils &&
      this.cachedServerUtils.normalizedSrcPage === normalizedSrcPage &&
      this.cachedServerUtils.routesManifest === routesManifest &&
      this.cachedServerUtils.isPagesRoute === isPagesRoute &&
      this.cachedServerUtils.pageIsDynamic === pageIsDynamic &&
      this.cachedServerUtils.trailingSlash === trailingSlash
    ) {
      serverUtils = this.cachedServerUtils.value
    } else {
      serverUtils = getServerUtils({
        page: normalizedSrcPage,
        i18n: isPagesRoute ? i18n : undefined,
        basePath,
        rewrites,
        pageIsDynamic,
        trailingSlash,
        caseSensitive: Boolean(routesManifest.caseSensitive),
      })
      this.cachedServerUtils = {
        normalizedSrcPage,
        routesManifest,
        isPagesRoute,
        pageIsDynamic,
        trailingSlash,
        value: serverUtils,
      }
    }

    const domainLocale = i18n?.domains?.length
      ? detectDomainLocale(
          i18n.domains,
          getHostname(parsedUrl, req.headers),
          detectedLocale
        )
      : undefined

    if (Boolean(domainLocale)) {
      addRequestMeta(req, 'isLocaleDomain', Boolean(domainLocale))
    }

    const defaultLocale =
      getRequestMeta(req, 'defaultLocale') ||
      domainLocale?.defaultLocale ||
      i18n?.defaultLocale

    // Ensure parsedUrl.pathname includes locale before processing
    // rewrites or they won't match correctly.
    if (defaultLocale && !detectedLocale && isPagesRoute) {
      parsedUrl.pathname = `/${defaultLocale}${parsedUrl.pathname === '/' ? '' : parsedUrl.pathname}`
    }
    const locale =
      getRequestMeta(req, 'locale') || detectedLocale || defaultLocale

    const hasConfiguredRewrites = Boolean(
      rewrites.beforeFiles?.length ||
      rewrites.afterFiles?.length ||
      rewrites.fallback?.length
    )

    let rewriteParams: Record<string, string>
    let rewrittenParsedUrl: UrlWithParsedQuery
    let rewriteParamKeys: string[]
    if (hasConfiguredRewrites) {
      const rewriteRes = serverUtils.handleRewrites(req, parsedUrl)
      rewriteParams = rewriteRes.rewriteParams
      rewrittenParsedUrl = rewriteRes.rewrittenParsedUrl as UrlWithParsedQuery
      rewriteParamKeys = Object.keys(rewriteParams)
      Object.assign(parsedUrl.query, rewrittenParsedUrl.query)
    } else {
      rewriteParams = {}
      rewrittenParsedUrl = parsedUrl
      rewriteParamKeys = []
    }

    // after processing rewrites we want to remove locale
    // from parsedUrl pathname
    if (i18n && isPagesRoute) {
      parsedUrl.pathname = normalizeLocalePath(
        parsedUrl.pathname || '/',
        i18n.locales
      ).pathname

      if (rewrittenParsedUrl !== parsedUrl) {
        rewrittenParsedUrl.pathname = normalizeLocalePath(
          rewrittenParsedUrl.pathname || '/',
          i18n.locales
        ).pathname
      }
    }

    let params: Record<string, undefined | string | string[]> | undefined =
      getRequestMeta(req, 'params')

    // attempt parsing from pathname
    if (!params && serverUtils.dynamicRouteMatcher) {
      const matchPathname =
        rewrittenParsedUrl?.pathname || parsedUrl.pathname || '/'
      const paramsMatch = serverUtils.dynamicRouteMatcher(
        isNextDataRequest ? normalizeDataPath(matchPathname) : matchPathname
      )
      const paramsResult = serverUtils.normalizeDynamicRouteParams(
        paramsMatch || {},
        true
      )

      if (paramsResult.hasValidParams) {
        params = paramsResult.params
      }
    }

    const metaQuery = getRequestMeta(req, 'query')
    const query =
      metaQuery ||
      (hasInitialQuery || rewriteParamKeys.length > 0
        ? { ...parsedUrl.query }
        : {})
    const hasQueryEntries =
      Boolean(metaQuery) || hasInitialQuery || rewriteParamKeys.length > 0

    const routeParamKeys = new Set<string>()
    const combinedParamKeys: string[] = []

    // We don't include rewriteParamKeys in the combinedParamKeys
    // for app router since the searchParams is populated from the
    // URL so we don't want to strip the rewrite params from the URL
    // so that searchParams can include them.
    if (isPagesRoute && (rewriteParamKeys.length > 0 || pageIsDynamic)) {
      for (const key of [
        ...rewriteParamKeys,
        ...Object.keys(serverUtils.defaultRouteMatches || {}),
      ]) {
        const originalValue = Array.isArray(originalQuery[key])
          ? originalQuery[key].join('')
          : originalQuery[key]

        const queryValue = Array.isArray(query[key])
          ? query[key].join('')
          : query[key]

        if (!(key in originalQuery) || originalValue === queryValue) {
          combinedParamKeys.push(key)
        }
      }
    }

    if ((req.url && req.url.includes('?')) || combinedParamKeys.length > 0) {
      serverUtils.normalizeCdnUrl(req, combinedParamKeys)
    }
    if (hasQueryEntries) {
      // When Next is not hosted in a single process, upstream proxies will add query values for route params that were used to match the route.
      // Outside of that environment, there is no reason to do any normalization to honor those query values.
      if (!routerServerContext?.isWrappedByNextServer) {
        serverUtils.normalizeQueryParams(query, routeParamKeys)
      } else {
        serverUtils.filterInternalQuery(query, [])
      }
    }
    if (hasInitialQuery) {
      serverUtils.filterInternalQuery(originalQuery, combinedParamKeys)
    }

    if (pageIsDynamic) {
      const queryResult = serverUtils.normalizeDynamicRouteParams(query, true)

      const paramsResult = serverUtils.normalizeDynamicRouteParams(
        params || {},
        true
      )

      let paramsToInterpolate: ParsedUrlQuery

      if (
        // if both query and params are valid but one
        // provided more information and the query params
        // were nxtP prefixed rely on that one
        query &&
        params &&
        paramsResult.hasValidParams &&
        queryResult.hasValidParams &&
        routeParamKeys.size > 0 &&
        Object.keys(paramsResult.params).length <=
          Object.keys(queryResult.params).length
      ) {
        paramsToInterpolate = queryResult.params
        params = Object.assign(queryResult.params)
      } else {
        paramsToInterpolate =
          paramsResult.hasValidParams && params
            ? params
            : queryResult.hasValidParams
              ? query
              : {}
      }

      if (req.url && req.url.includes('[')) {
        req.url = serverUtils.interpolateDynamicPath(
          req.url,
          paramsToInterpolate
        )
      }
      if (parsedUrl.pathname && parsedUrl.pathname.includes('[')) {
        parsedUrl.pathname = serverUtils.interpolateDynamicPath(
          parsedUrl.pathname,
          paramsToInterpolate
        )
      }
      if (originalPathname.includes('[')) {
        originalPathname = serverUtils.interpolateDynamicPath(
          originalPathname,
          paramsToInterpolate
        )
      }

      // try pulling from query if valid
      if (!params) {
        if (queryResult.hasValidParams) {
          params = Object.assign({}, queryResult.params)

          // If we pulled from query remove it so it's
          // only in params
          for (const key in serverUtils.defaultRouteMatches) {
            delete query[key]
          }
        } else {
          // use final params from URL matching
          const paramsMatch = serverUtils.dynamicRouteMatcher?.(
            normalizeDataPath(
              localeResult?.pathname || parsedUrl.pathname || '/'
            )
          )
          // we don't normalize these as they are allowed to be
          // the literal slug matches here e.g. /blog/[slug]
          // actually being requested
          if (paramsMatch) {
            params = Object.assign({}, paramsMatch)
          }
        }
      }

      if (
        params &&
        routeParamKeys.size > 0 &&
        !paramsResult.hasValidParams &&
        !queryResult.hasValidParams
      ) {
        for (const key of routeParamKeys) {
          if (query[key] !== undefined) {
            params[key] = query[key]
          }
        }
        addRequestMeta(req, 'resolvedRouteParamKeys', routeParamKeys)
      }
    }

    // Remove any normalized params from the query if they
    // weren't present as non-prefixed query key e.g.
    // ?search=1&nxtPsearch=hello we don't delete search
    if (routeParamKeys.size > 0) {
      for (const key of routeParamKeys) {
        if (!(key in originalQuery)) {
          delete query[key]
        } else if (
          originalQuery[key] &&
          query[key] &&
          originalQuery[key] !== query[key]
        ) {
          query[key] = originalQuery[key]
        }
      }
    }

    const { isOnDemandRevalidate, revalidateOnlyGenerated } =
      checkIsOnDemandRevalidate(req.headers, previewProps)

    let isDraftMode = false
    let previewData: PreviewData

    // preview data relies on non-edge utils
    if (process.env.NEXT_RUNTIME !== 'edge' && res) {
      if (
        isOnDemandRevalidate ||
        (!req.headers.cookie && !(SYMBOL_PREVIEW_DATA in req))
      ) {
        previewData = false
      } else {
        const { tryGetPreviewData } =
          require('../api-utils/node/try-get-preview-data') as typeof import('../api-utils/node/try-get-preview-data')

        previewData = tryGetPreviewData(
          req,
          res,
          previewProps,
          Boolean(multiZoneDraftMode)
        )
        isDraftMode = previewData !== false
      }
    }

    if (!nextConfig) {
      throw new Error("Invariant: nextConfig couldn't be loaded")
    }

    if (process.env.NEXT_RUNTIME !== 'edge') {
      const removeListeners = Boolean(
        nextConfig.experimental.removeUncaughtErrorAndRejectionListeners
      )
      if (!cachedInstallProcessErrorHandlers) {
        cachedInstallProcessErrorHandlers = (
          require('../node-environment-extensions/process-error-handlers') as typeof import('../node-environment-extensions/process-error-handlers')
        ).installProcessErrorHandlers
      }
      cachedInstallProcessErrorHandlers(removeListeners)
    }

    let resolvedPathname: string
    let encodedResolvedPathname: string
    if (!pageIsDynamic) {
      encodedResolvedPathname =
        normalizedSrcPage === '/index' ? '/' : normalizedSrcPage
      resolvedPathname = pageMeta.staticResolvedPathname
    } else {
      resolvedPathname = normalizedSrcPage
      if (params) {
        resolvedPathname = serverUtils.interpolateDynamicPath(
          resolvedPathname,
          params
        )
      }
      if (resolvedPathname === '/index') {
        resolvedPathname = '/'
      }
      encodedResolvedPathname = resolvedPathname
      try {
        resolvedPathname = decodePathParams(resolvedPathname)
      } catch (_) {}
      resolvedPathname = removeTrailingSlash(resolvedPathname)
    }

    if (
      res &&
      Boolean(req.headers['x-nextjs-data']) &&
      (!res.statusCode || res.statusCode === 200)
    ) {
      res.setHeader(
        'x-nextjs-matched-path',
        removeTrailingSlash(`${locale ? `/${locale}` : ''}${normalizedSrcPage}`)
      )
    }

    let deploymentId
    if (nextConfig.experimental?.runtimeServerDeploymentId) {
      if (!process.env.NEXT_DEPLOYMENT_ID) {
        throw new Error(
          'process.env.NEXT_DEPLOYMENT_ID is missing but runtimeServerDeploymentId is enabled'
        )
      }
      deploymentId = process.env.NEXT_DEPLOYMENT_ID
    } else {
      deploymentId = nextConfig.deploymentId || ''
    }

    return {
      query,
      originalQuery,
      originalPathname,
      params,
      parsedUrl,
      locale,
      isNextDataRequest,
      locales: i18n?.locales,
      defaultLocale,
      isDraftMode,
      previewData,
      pageIsDynamic,
      resolvedPathname,
      encodedResolvedPathname,
      isOnDemandRevalidate,
      revalidateOnlyGenerated,
      ...manifests,
      // loadManifest returns a readonly object, but we don't want to propagate that throughout the
      // whole codebase (for now)
      nextConfig:
        nextConfig satisfies DeepReadonly<NextConfigRuntime> as NextConfigRuntime,
      routerServerContext,
      deploymentId,
      clientAssetToken: nextConfig.supportsImmutableAssets ? '' : deploymentId,
    }
  }

  public getResponseCache(req: IncomingMessage | BaseNextRequest) {
    if (!this.responseCache) {
      const minimalMode = getRequestMeta(req, 'minimalMode') ?? false
      this.responseCache = new ResponseCache({
        minimalMode,
        route: this.cacheOwner,
      })
    }
    return this.responseCache
  }

  public async handleResponse({
    req,
    nextConfig,
    cacheKey,
    routeKind,
    isFallback,
    previewProps,
    prerenderManifest,
    isRoutePPREnabled,
    isOnDemandRevalidate,
    revalidateOnlyGenerated,
    responseGenerator,
    waitUntil,
    isMinimalMode,
  }: {
    req: IncomingMessage | BaseNextRequest
    nextConfig: NextConfigRuntime
    cacheKey: string | null
    routeKind: RouteKind
    isFallback?: boolean
    previewProps: DeepReadonly<__ApiPreviewProps>
    prerenderManifest: DeepReadonly<PrerenderManifestRuntime>
    isRoutePPREnabled?: boolean
    isOnDemandRevalidate?: boolean
    revalidateOnlyGenerated?: boolean
    responseGenerator: ResponseGenerator
    waitUntil?: WaitUntil
    isMinimalMode: boolean
  }) {
    const responseCache = this.getResponseCache(req)
    const cacheEntry = await responseCache.get(cacheKey, responseGenerator, {
      routeKind,
      isFallback,
      isRoutePPREnabled,
      isOnDemandRevalidate,
      // A Next.js Segment Cache prefetch uses the `Next-Router-Prefetch`
      // header (surfaced as the `isPrefetchRSCRequest` request meta), not the
      // standard browser `purpose: prefetch` header. Recognize both so the
      // response cache treats segment prefetches as prefetches — most
      // importantly, so a prefetch that misses serves a fallback shell rather
      // than joining an in-flight background (concrete) revalidation.
      isPrefetch:
        req.headers.purpose === 'prefetch' ||
        getRequestMeta(req, 'isPrefetchRSCRequest') === true,
      // Use x-invocation-id header to scope the in-memory cache to a single
      // revalidation request in minimal mode.
      invocationID: req.headers['x-invocation-id'] as string | undefined,
      incrementalCache: await this.getIncrementalCache(
        req,
        nextConfig,
        previewProps,
        prerenderManifest,
        isMinimalMode
      ),
      waitUntil,
    })

    if (!cacheEntry) {
      if (
        cacheKey &&
        // revalidate only generated can bail even if cacheKey is provided
        !(isOnDemandRevalidate && revalidateOnlyGenerated)
      ) {
        // A cache entry might not be generated if a response is written
        // in `getInitialProps` or `getServerSideProps`, but those shouldn't
        // have a cache key. If we do have a cache key but we don't end up
        // with a cache entry, then either Next.js or the application has a
        // bug that needs fixing.
        throw new Error('invariant: cache entry required but not generated')
      }
    }
    return cacheEntry
  }
}
