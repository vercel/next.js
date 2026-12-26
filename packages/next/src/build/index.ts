import {
  getRouteCacheKey,
  ROUTE_CACHE_DIRECTORY,
} from '../server/lib/route-cache-key'
import { RouteKind } from '../server/route-kind'
import type { PagesManifest } from './webpack/plugins/pages-manifest-plugin'
import type {
  ExportPathMap,
  NextConfigComplete,
  NextConfigRuntime,
} from '../server/config-shared'
import type { MiddlewareManifest } from './webpack/plugins/middleware-plugin'
import type { ActionManifest } from './webpack/plugins/flight-client-entry-plugin'
import type { CacheControl, Revalidate } from '../server/lib/cache-control'
import type { PrefetchHints } from '../shared/lib/app-router-types'

import '../lib/setup-exception-listeners'
import { resolveBuildPaths } from '../lib/resolve-build-paths'

import { loadEnvConfig, type LoadedEnvFiles } from '@next/env'
import { bold, yellow } from '../lib/picocolors'
import { makeRe } from 'next/dist/compiled/picomatch'
import { existsSync, promises as fs } from 'fs'
import os from 'os'
import { ForkServer, Worker, type WorkerKillBudget } from '../lib/worker/index'
import { defaultConfig, getNextConfigRuntime } from '../server/config-shared'
import devalue from 'next/dist/compiled/devalue'
import findUp from 'next/dist/compiled/find-up'
import { nanoid } from 'next/dist/compiled/nanoid/index.cjs'
import path from 'path'
import { resolveCacheHandlerPathToFilesystem } from '../lib/format-dynamic-import-path'
import {
  STATIC_STATUS_PAGE_GET_INITIAL_PROPS_ERROR,
  PUBLIC_DIR_MIDDLEWARE_CONFLICT,
  MIDDLEWARE_FILENAME,
  PROXY_FILENAME,
  PAGES_DIR_ALIAS,
  INSTRUMENTATION_HOOK_FILENAME,
  RSC_SUFFIX,
  PRERENDER_REVALIDATE_HEADER,
  PRERENDER_REVALIDATE_ONLY_GENERATED_HEADER,
  NEXT_CACHE_REVALIDATE_TAG_TOKEN_HEADER,
  NEXT_CACHE_REVALIDATED_TAGS_HEADER,
  MATCHED_PATH_HEADER,
  type RSC_SEGMENTS_DIR_SUFFIX,
  type RSC_SEGMENT_SUFFIX,
} from '../lib/constants'
import { FileType, fileExists } from '../lib/file-exists'
import { findPagesDir } from '../lib/find-pages-dir'
import loadCustomRoutes, {
  normalizeRouteRegex,
} from '../lib/load-custom-routes'
import type {
  CustomRoutes,
  Header,
  Redirect,
  Rewrite,
  RouteHas,
} from '../lib/load-custom-routes'
import { nonNullable } from '../lib/non-nullable'
import { recursiveDeleteSyncWithAsyncRetries } from '../lib/recursive-delete'
import { verifyPartytownSetup } from '../lib/verify-partytown-setup'
import {
  BUILD_ID_FILE,
  BUILD_MANIFEST,
  CLIENT_STATIC_FILES_PATH,
  EXPORT_DETAIL,
  EXPORT_MARKER,
  IMAGES_MANIFEST,
  PAGES_MANIFEST,
  PHASE_PRODUCTION_BUILD,
  PREFETCH_HINTS,
  PRERENDER_MANIFEST,
  REACT_LOADABLE_MANIFEST,
  ROUTES_MANIFEST,
  SERVER_DIRECTORY,
  SERVER_FILES_MANIFEST,
  STATIC_STATUS_PAGES,
  MIDDLEWARE_MANIFEST,
  APP_PATHS_MANIFEST,
  APP_PATH_ROUTES_MANIFEST,
  NEXT_FONT_MANIFEST,
  SUBRESOURCE_INTEGRITY_MANIFEST,
  MIDDLEWARE_BUILD_MANIFEST,
  MIDDLEWARE_REACT_LOADABLE_MANIFEST,
  SERVER_REFERENCE_MANIFEST,
  FUNCTIONS_CONFIG_MANIFEST,
  DYNAMIC_CSS_MANIFEST,
  TURBOPACK_CLIENT_MIDDLEWARE_MANIFEST,
  PREVIEW_PROPS_MANIFEST,
} from '../shared/lib/constants'
import {
  UNDERSCORE_NOT_FOUND_ROUTE,
  UNDERSCORE_NOT_FOUND_ROUTE_ENTRY,
  UNDERSCORE_GLOBAL_ERROR_ROUTE,
  UNDERSCORE_GLOBAL_ERROR_ROUTE_ENTRY,
} from '../shared/lib/entry-constants'
import { isDynamicRoute } from '../shared/lib/router/utils'
import { Bundler, finalizeBundlerFromConfig } from '../lib/bundler'
import type { __ApiPreviewProps } from '../server/api-utils'
import loadConfig from '../server/config'
import type { BuildManifest } from '../server/get-page-files'
import { normalizePagePath } from '../shared/lib/page-path/normalize-page-path'
import { getPrerenderManifestRoutePath } from '../shared/lib/page-path/prerender-manifest-route-path'
import { getPagePath } from '../server/require'
import * as ciEnvironment from '../server/ci-info'
import {
  turborepoTraceAccess,
  TurborepoAccessTraceResult,
  writeTurborepoAccessTraceResult,
} from './turborepo-access-trace'

import {
  eventBuildOptimize,
  eventCliSession,
  eventBuildFeatureUsage,
  eventNextPlugins,
  EVENT_BUILD_FEATURE_USAGE,
  eventPackageUsedInGetServerSideProps,
  eventBuildCompleted,
  eventBuildFailed,
} from '../telemetry/events'
import type { EventBuildFeatureUsage } from '../telemetry/events'
import { Telemetry } from '../telemetry/storage'
import { discoverRoutes, createPagesMapping } from './route-discovery'
import { sortByPageExts } from './sort-by-page-exts'
import { getConventionFileBaseName } from './get-convention-file-base-name'
import { getStaticInfoIncludingLayouts } from './get-static-info-including-layouts'
import { readGoProxyConfig, readGoRouteConfig } from './analysis/go-config'
import { ensureGoSdk, goSdkOptions } from '../lib/go-sdk'
import { PAGE_TYPES } from '../lib/page-types'
import { generateBuildId } from './generate-build-id'
import { isWriteable } from './is-writeable'
import * as Log from './output/log'
import createSpinner, { finishSpinner } from './spinner'
import { trace, flushAllTraces, setGlobal, type Span } from '../trace'
import { readAnalyzeRoutes, writeAnalyzeSnapshot } from './analyze/snapshot'
import {
  detectConflictingPaths,
  printPrerenderMatchers,
  printCustomRoutes,
  printTreeView,
  copyTracedFiles,
  isReservedPage,
  isAppBuiltinPage,
  collectRoutesUsingEdgeRuntime,
  collectMeta,
  isProxyFile,
  pageToRoute,
} from './utils'
import type { DynamicManifestRoute, PageInfo, PageInfos } from './utils'
import { INSTRUMENTATION_INJECT_STUB_PATH } from './next-dir-paths'
import type {
  FallbackRouteParam,
  PrerenderRouteMatcher,
  PrerenderedRoute,
} from './static-paths/types'
import type { AppSegmentConfig } from './segment-config/app/app-segment-config'
import type { ParamMatching } from './segment-config/app/app-segments'
import { validateParamMatchingCoherence } from './static-paths/param-matching'
import { writeBuildId } from './write-build-id'
import { normalizeLocalePath } from '../shared/lib/i18n/normalize-locale-path'
import isError from '../lib/is-error'
import type { NextError } from '../lib/is-error'
import { isEdgeRuntime } from '../lib/is-edge-runtime'
import { recursiveCopy } from '../lib/recursive-copy'
import { lockfilePatchPromise, teardownTraceSubscriber } from './swc'
import { installBindings } from './swc/install-bindings'
import {
  getNamedRouteRegex,
  getRouteRegex,
} from '../shared/lib/router/utils/route-regex'
import { getFilesInDir } from '../lib/get-files-in-dir'
import { eventSwcPlugins } from '../telemetry/events/swc-plugins'
import {
  compareAppPaths,
  normalizeAppPath,
  selectAppPageEntry,
} from '../shared/lib/router/utils/app-paths'
import {
  ACTION_HEADER,
  type NEXT_ROUTER_PREFETCH_HEADER,
  type RSC_HEADER,
  type RSC_CONTENT_TYPE_HEADER,
  type NEXT_DID_POSTPONE_HEADER,
  type NEXT_ROUTER_SEGMENT_PREFETCH_HEADER,
  type NEXT_REWRITTEN_PATH_HEADER,
  type NEXT_REWRITTEN_QUERY_HEADER,
} from '../client/components/app-router-headers'
import { webpackBuild } from './webpack-build'
import { NextBuildContext } from './build-context'
import { normalizePathSep } from '../shared/lib/page-path/normalize-path-sep'
import { isAppRouteRoute } from '../lib/is-app-route-route'
import { getStaticMetadataPrerenderPathname } from '../lib/metadata/get-metadata-route'
import { isStaticMetadataFile } from '../lib/metadata/is-metadata-route'
import { createClientRouterFilter } from '../lib/create-client-router-filter'
import { startTypeChecking } from './type-check'
import {
  createWorkerKillBudget,
  getStaticWorkerMemoryOptions,
  isStaticWorkerKillRecoveryEnabled,
  recoverMemoryAfterWorkerKill,
} from './static-worker-memory'
import { removeStaleDevTypes } from '../lib/typescript/remove-stale-dev-types'
import { generateInterceptionRoutesRewrites } from '../lib/generate-interception-routes-rewrites'

import { buildDataRoute } from '../server/lib/router-utils/build-data-route'
import type { BuildTraceContext } from './webpack/plugins/next-trace-entrypoints-plugin'
import { formatManifest } from './manifests/formatter/format-manifest'
import {
  recordFrameworkVersion,
  updateBuildDiagnostics,
  recordFetchMetrics,
} from '../diagnostics/build-diagnostics'
import {
  getEnvInfo,
  logExperimentalInfo,
  logStartInfo,
  type ConfiguredExperimentalFeature,
} from '../server/lib/app-info-log'
import type { NextEnabledDirectories } from '../server/base-server'
import { getBuildDistDir, hasCustomExportOutput } from '../export/utils'
import { traceMemoryUsage } from '../lib/memory/trace'
import { generateEncryptionKeyBase64 } from '../server/app-render/encryption-utils-server'
import type { DeepReadonly } from '../shared/lib/deep-readonly'
import uploadTrace from '../trace/upload-trace'
import { FallbackMode, fallbackModeToFallbackField } from '../lib/fallback'
import { RenderingMode } from './rendering-mode'
import { InvariantError } from '../shared/lib/invariant-error'
import { HTML_LIMITED_BOT_UA_RE_STRING } from '../shared/lib/router/utils/is-bot'
import type { UseCacheTrackerKey } from './webpack/plugins/telemetry-plugin/use-cache-tracker-utils'

import { turbopackBuild } from './turbopack-build'
import { formatWarningsHeader } from './print-build-errors'
import { inlineStaticEnv } from '../lib/inline-static-env'
import { populateStaticEnv } from '../lib/static-env'
import { durationToString, hrtimeDurationToString } from './duration-to-string'
import { traceGlobals } from '../trace/shared'
import { runAfterProductionCompile } from './after-production-compile'
import { generatePreviewKeys } from './preview-key-utils'
import { handleBuildComplete } from './adapter/build-complete'
import { loadAdapter } from './adapter/load-adapter'
import {
  sortPageObjects,
  sortPages,
  sortPagesObject,
  sortSortableRouteObjects,
} from '../shared/lib/router/utils/sortable-routes'
import { cp, mkdir } from 'fs/promises'
import {
  createRouteTypesManifest,
  writeRouteTypesManifest,
  writeValidatorFile,
} from '../server/lib/router-utils/route-types-utils'
import { writeCacheLifeTypes } from '../server/lib/router-utils/cache-life-type-utils'
import { writeRootParamsTypes } from '../server/lib/router-utils/root-params-type-utils'
import { Lockfile } from './lockfile'
import {
  buildPrefetchSegmentDataRoute,
  type PrefetchSegmentDataRoute,
} from '../server/lib/router-utils/build-prefetch-segment-data-route'
import { generateRoutesManifest } from './generate-routes-manifest'
import { buildCustomRoute } from '../lib/build-custom-route'
import { generateMarkdownRewrites } from './accept-markdown-rewrites'
import { MARKDOWN_ARTIFACT_DIRECTORY } from '../server/lib/accept-markdown'
import { validateAppPaths } from './validate-app-paths'
import { throwMissingGspErrorInStaticRoute } from '../shared/lib/errors/ensure-static-gsp-errors'
import { isEmptyParams } from '../server/lib/params-utils'

type Fallback = null | boolean | string

export type PrerenderRouteType = 'route' | 'fallback' | 'shell' | 'page'
export type PrerenderResponse = 'empty' | 'initial' | 'complete'
export type PrerenderCompute = 'blocking' | 'dynamic' | 'resuming' | 'static'

/**
 * Classification for the primary response in a prerender group.
 */
interface PrerenderManifestClassification {
  /** Which URLs this prerender can serve. */
  routeType?: PrerenderRouteType

  /** The completeness of the prerendered response. */
  response?: PrerenderResponse

  /**
   * The request-time compute mode for this output. Blocking outputs wait for
   * generation or revalidation when no usable cached prerender is available.
   */
  compute?: PrerenderCompute

  /** The byte size of this route's prerendered HTML. */
  htmlSize?: number
}

export interface PrerenderManifestRoute extends PrerenderManifestClassification {
  dataRoute: string | null
  experimentalBypassFor?: RouteHas[]

  /**
   * The headers that should be served along side this prerendered route.
   */
  initialHeaders?: Record<string, string>

  /**
   * The status code that should be served along side this prerendered route.
   */
  initialStatus?: number

  /**
   * The revalidate value for this route. This might be inferred from:
   * - route segment configs
   * - fetch calls
   * - unstable_cache
   * - "use cache"
   */
  initialRevalidateSeconds: Revalidate

  /**
   * The expire value for this route, which is inferred from the "use cache"
   * functions that are used by the route, or the expireTime config.
   */
  initialExpireSeconds: number | undefined

  /**
   * The build sets this to `dataRoute` for a PPR page with a complete static
   * RSC payload. These prerenders have no postponed work or unresolved fallback
   * params. Its absence does not disable segment or runtime prefetching.
   */
  prefetchDataRoute: string | null | undefined

  /**
   * The dynamic route that this statically prerendered route is based on. If
   * this is null, then the route was not based on a dynamic route.
   */
  srcRoute: string | null

  /**
   * @deprecated use `renderingMode` instead
   */
  experimentalPPR: boolean | undefined

  /**
   * The rendering mode for this route. Only `undefined` when not an app router
   * route.
   */
  renderingMode: RenderingMode | undefined

  // TODO(ensure-static): communicate this in a better way
  /**
   * Whether this page had `ensureStatic = "navigation"`
   * */
  _isEnsureStaticPage?: true

  /**
   * The headers that are allowed to be used when revalidating this route. These
   * are used internally by Next.js to revalidate routes.
   */
  allowHeader: string[]
}

export interface DynamicPrerenderManifestRoute extends PrerenderManifestClassification {
  dataRoute: string | null
  dataRouteRegex: string | null
  experimentalBypassFor?: RouteHas[]
  fallback: Fallback

  /**
   * A configured blocking policy must not be replaced by on-demand fallback
   * shell generation when Partial Prefetching is enabled.
   */
  isExplicitlyBlocking?: true

  /**
   * Parameter-matching restrictions used by Next.js when constructing client
   * route trees. Unlike legacy fallback=false, only these parameters are closed.
   */
  notFoundParams?: readonly string[]

  /**
   * The unresolved fallback route params that can still be specialized into a
   * more specific prerendered shell because their segments export
   * `generateStaticParams`.
   */
  remainingPrerenderableParams?: readonly FallbackRouteParam[]

  /**
   * Whether this candidate must produce a nonempty static shell.
   */
  throwOnEmptyStaticShell?: boolean

  /**
   * When defined, it describes the revalidation configuration for the fallback
   * route.
   */
  fallbackRevalidate: Revalidate | undefined

  /**
   * When defined, it describes the expire configuration for the fallback route.
   */
  fallbackExpire: number | undefined

  /**
   * The headers that should used when serving the fallback.
   */
  fallbackHeaders?: Record<string, string>

  /**
   * The status code that should be used when serving the fallback.
   */
  fallbackStatus?: number

  /**
   * The root params that are unknown for this fallback route.
   */
  fallbackRootParams: readonly string[] | undefined

  /**
   * The fallback route params for this route that were parsed from the loader
   * tree.
   */
  fallbackRouteParams: readonly FallbackRouteParam[] | undefined

  /**
   * The source route that this fallback route is based on. This is a reference
   * so that we can associate this dynamic route with the correct source.
   */
  fallbackSourceRoute: string | undefined

  prefetchDataRoute: string | null | undefined
  prefetchDataRouteRegex: string | null | undefined
  routeRegex: string

  /**
   * @deprecated use `renderingMode` instead
   */
  experimentalPPR: boolean | undefined

  /**
   * The rendering mode for this route. Only `undefined` when not an app router
   * route.
   */
  renderingMode: RenderingMode | undefined

  // TODO(ensure-static): communicate this in a better way
  /**
   * Whether this page had `ensureStatic = "navigation"`
   * */
  _isEnsureStaticPage?: true

  /**
   * The headers that are allowed to be used when revalidating this route. These
   * are used internally by Next.js to revalidate routes.
   */
  allowHeader: string[]
}

/**
 * The headers that are allowed to be used when revalidating routes. Currently
 * this includes both headers used by the pages and app routers.
 */
const ALLOWED_HEADERS: string[] = [
  'host',
  MATCHED_PATH_HEADER,
  PRERENDER_REVALIDATE_HEADER,
  PRERENDER_REVALIDATE_ONLY_GENERATED_HEADER,
  NEXT_CACHE_REVALIDATED_TAGS_HEADER,
  NEXT_CACHE_REVALIDATE_TAG_TOKEN_HEADER,
]

export type PrerenderManifest = {
  version: 4
  /**
   * Temporary compatibility marker for hosts without adapter support for
   * parameter matching. This will be removed; it is not an API-usage signal.
   */
  __private_unstable_hasParamMatching?: true
  routes: { [route: string]: PrerenderManifestRoute }
  dynamicRoutes: { [route: string]: DynamicPrerenderManifestRoute }
  notFoundRoutes: string[]
  /** @deprecated only kept for the builder, use PreviewPropsManifest within Next.js itself */
  preview: __ApiPreviewProps
}

function getPprAppPageClassification(
  route: string,
  result:
    | {
        hasEmptyStaticShell?: boolean
        hasPostponed?: boolean
        hasPendingUi?: boolean
        htmlSize?: number
      }
    | undefined
): Required<
  Pick<PrerenderManifestClassification, 'response' | 'compute' | 'htmlSize'>
> {
  if (typeof result?.htmlSize !== 'number') {
    throw new InvariantError(
      `Expected an HTML size for prerendered app route "${route}"`
    )
  }

  if (
    typeof result.hasEmptyStaticShell !== 'boolean' ||
    typeof result.hasPostponed !== 'boolean' ||
    typeof result.hasPendingUi !== 'boolean'
  ) {
    throw new InvariantError(
      `Expected prerender classification data for PPR route "${route}"`
    )
  }

  return {
    response: result.hasEmptyStaticShell
      ? 'empty'
      : result.hasPendingUi || result.hasPostponed
        ? 'initial'
        : 'complete',
    compute: result.hasPostponed
      ? result.hasEmptyStaticShell
        ? 'dynamic'
        : 'resuming'
      : 'static',
    htmlSize: result.htmlSize,
  }
}

function getStaticAppPageClassification(
  route: string,
  result: { htmlSize?: number } | undefined
): Required<
  Pick<
    PrerenderManifestClassification,
    'routeType' | 'response' | 'compute' | 'htmlSize'
  >
> {
  if (typeof result?.htmlSize !== 'number') {
    throw new InvariantError(
      `Expected an HTML size for prerendered app route "${route}"`
    )
  }

  return {
    routeType: 'page',
    response: 'complete',
    compute: 'static',
    htmlSize: result.htmlSize,
  }
}

function getPagesFallbackClassification(
  fallback: Fallback
): PrerenderManifestClassification {
  if (fallback === null) {
    return {
      routeType: 'page',
      response: 'empty',
      compute: 'blocking',
    }
  }

  if (typeof fallback === 'string' || fallback === true) {
    return {
      routeType: 'fallback',
      response: 'initial',
      compute: 'static',
    }
  }

  return {}
}

export type SubresourceIntegrityManifest = Record<string, string>
export type PreviewPropsManifest = __ApiPreviewProps

// Which builds write a field of a prerender manifest route for the runtime:
// - 'minimal': every build, as it's also read in minimal mode.
// - 'default': only builds without the `minimalModeOnly` adapter capability,
//   as it's only read outside of minimal mode (e.g. by `next start`).
type RuntimeKeyMode = 'minimal' | 'default'

// The keys of `Route` whose mode in `Modes` is `Mode`.
type RuntimeKeysWithMode<
  Route,
  Modes extends Partial<Record<keyof Route, RuntimeKeyMode>>,
  Mode extends RuntimeKeyMode,
> = Extract<
  { [K in keyof Modes]-?: Modes[K] extends Mode ? K : never }[keyof Modes],
  keyof Route
>

// Every field of a prerender manifest route that the runtime reads, so that
// the per-route manifests can't silently drop a field when one is added.
const PRERENDER_MANIFEST_ROUTE_RUNTIME_KEYS = {
  // Collecting page info: route kind and Cache Components/PPR configuration.
  renderingMode: 'minimal',
  // Compile: the source page's route identity (see isRouteCacheOwner).
  srcRoute: 'minimal',
  // Compile/collecting page info: derived from the output pathname and router kind,
  // including paths returned by generateStaticParams/getStaticPaths.
  dataRoute: 'minimal',
  // Collecting page info: the route's ensureStatic: 'navigation' configuration.
  _isEnsureStaticPage: 'minimal',
  // Prerendering: classifies the output as static or requiring dynamic/resume work.
  compute: 'default',
  // Prerendering: classifies the emitted response as empty, initial, or complete.
  response: 'default',
  // Prerendering: presence depends on whether a complete static RSC payload was emitted.
  // Only checked for existence in packages/next/src/build/templates/app-page-runtime.ts.
  prefetchDataRoute: 'default',
  // Prerendering: collected cache lifetimes, with route-config defaults.
  initialRevalidateSeconds: 'default',
  // Prerendering: collected cache expiration, with the expireTime config fallback.
  initialExpireSeconds: 'default',
} as const satisfies Partial<
  Record<keyof PrerenderManifestRoute, RuntimeKeyMode>
>

export type PrerenderManifestRouteRuntime = Pick<
  PrerenderManifestRoute,
  RuntimeKeysWithMode<
    PrerenderManifestRoute,
    typeof PRERENDER_MANIFEST_ROUTE_RUNTIME_KEYS,
    'minimal'
  >
> &
  Partial<
    Pick<
      PrerenderManifestRoute,
      RuntimeKeysWithMode<
        PrerenderManifestRoute,
        typeof PRERENDER_MANIFEST_ROUTE_RUNTIME_KEYS,
        'default'
      >
    >
  >

const DYNAMIC_PRERENDER_MANIFEST_ROUTE_RUNTIME_KEYS = {
  // Collecting page info: route kind and Cache Components/PPR configuration.
  renderingMode: 'minimal',
  // Collecting page info: fallback/param policy is sufficient for minimal mode.
  // Prerendering can change an empty shell's inferred fallback from a pathname
  // to null (blocking), but only next start needs that distinction. Minimal-mode
  // policy checks only distinguish false; shell keys use the matched route key
  // when fallback is null, equivalent to the pathname before this adjustment.
  fallback: 'minimal',
  // Collecting page info: associates a generated fallback matcher with its source page.
  fallbackSourceRoute: 'minimal',
  // Collecting page info: route-tree params left unresolved by generateStaticParams.
  fallbackRouteParams: 'minimal',
  // Collecting page info: unresolved params eligible for specialization, derived
  // from generateStaticParams results and explicit param-matching policy.
  remainingPrerenderableParams: 'minimal',
  // Collecting page info: whether an empty static shell fails the build; also
  // determines which fallback params remain deferred during staged rendering.
  throwOnEmptyStaticShell: 'minimal',
  // Compile/collecting page info: derived from the generated matcher/output pathname and router kind.
  dataRoute: 'minimal',
  // Collecting page info: params restricted by the route's param-matching policy.
  notFoundParams: 'minimal',
  // Collecting page info: the route's ensureStatic: 'navigation' configuration.
  _isEnsureStaticPage: 'minimal',
  // Prerendering: shell execution requirements; collecting page info supplies the
  // static/dynamic/blocking policy for matchers without a prerendered shell.
  compute: 'default',
  // Prerendering: shell completeness; collecting page info supplies the classification
  // for blocking matchers without a prerendered shell and Pages Router fallbacks.
  response: 'default',
  // Compile: currently null for App Router dynamic entries, undefined for Pages Router.
  prefetchDataRoute: 'default',
  // Prerendering: the fallback shell's collected cache lifetime.
  fallbackRevalidate: 'default',
  // Prerendering: the fallback shell's collected expiration, with config defaults.
  fallbackExpire: 'default',
  // Collecting page info: root params left unresolved by generateStaticParams.
  fallbackRootParams: 'default',
  // Collecting page info: explicit blocking param policy, combined with the
  // final fallback mode (which can also depend on prerendering).
  isExplicitlyBlocking: 'default',
} as const satisfies Partial<
  Record<keyof DynamicPrerenderManifestRoute, RuntimeKeyMode>
>

export type DynamicPrerenderManifestRouteRuntime = Pick<
  DynamicPrerenderManifestRoute,
  RuntimeKeysWithMode<
    DynamicPrerenderManifestRoute,
    typeof DYNAMIC_PRERENDER_MANIFEST_ROUTE_RUNTIME_KEYS,
    'minimal'
  >
> &
  Partial<
    Pick<
      DynamicPrerenderManifestRoute,
      RuntimeKeysWithMode<
        DynamicPrerenderManifestRoute,
        typeof DYNAMIC_PRERENDER_MANIFEST_ROUTE_RUNTIME_KEYS,
        'default'
      >
    >
  >

// A version of PrerenderManifest that is only used internally at runtime, not for a builder.
export type PrerenderManifestRuntime = {
  version: 4
  routes: {
    [route: string]: PrerenderManifestRouteRuntime
  }
  dynamicRoutes: {
    [route: string]: DynamicPrerenderManifestRouteRuntime
  }
  notFoundRoutes: string[]
}

// The keys of `modes` that a build writes to the per-route manifests: all of
// them, or only the 'minimal' ones with the `minimalModeOnly` adapter
// capability.
function getRuntimeKeys<K extends string>(
  modes: Record<K, RuntimeKeyMode>,
  minimalModeOnly: boolean
): K[] {
  return (Object.keys(modes) as K[]).filter(
    (key) => !minimalModeOnly || modes[key] === 'minimal'
  )
}

function pickKeys<T extends object, K extends keyof T>(
  value: T,
  keys: readonly K[]
): Pick<T, K> {
  const result = {} as Pick<T, K>
  for (const key of keys) {
    result[key] = value[key]
  }
  return result
}

type ManifestBuiltRoute = {
  /**
   * The route pattern used to match requests for this route.
   */
  regex: string
}

export type ManifestRewriteRoute = ManifestBuiltRoute & Rewrite
export type ManifestRedirectRoute = ManifestBuiltRoute & Redirect
export type ManifestHeaderRoute = ManifestBuiltRoute & Header

export type ManifestRoute = ManifestBuiltRoute & {
  page: string
  namedRegex: string
  routeKeys: { [key: string]: string }

  /**
   * The prefetch segment data routes for this route. This is used to rewrite
   * the prefetch segment data routes (or the inverse) to the correct
   * destination.
   */
  prefetchSegmentDataRoutes?: PrefetchSegmentDataRoute[]

  /**
   * If true, this indicates that the route should not be considered for routing
   * for the internal router, and instead has been added to support external
   * routers.
   */
  skipInternalRouting?: boolean
}

type ManifestDataRoute = {
  page: string
  routeKeys?: { [key: string]: string }
  dataRouteRegex: string
  namedDataRouteRegex?: string
}

export type RoutesManifest = {
  version: number
  pages404: boolean
  appType: 'app' | 'pages' | 'hybrid'
  basePath: string
  redirects: Array<ManifestRedirectRoute>
  rewrites: {
    beforeFiles: Array<ManifestRewriteRoute>
    afterFiles: Array<ManifestRewriteRoute>
    fallback: Array<ManifestRewriteRoute>
  }
  headers: Array<ManifestHeaderRoute>
  onMatchHeaders: Array<ManifestHeaderRoute>
  staticRoutes: Array<ManifestRoute>
  dynamicRoutes: ReadonlyArray<DynamicManifestRoute>
  dataRoutes: Array<ManifestDataRoute>
  i18n?: {
    domains?: ReadonlyArray<{
      http?: true
      domain: string
      locales?: readonly string[]
      defaultLocale: string
    }>
    locales: readonly string[]
    defaultLocale: string
    localeDetection?: false
  }
  rsc: {
    header: typeof RSC_HEADER
    didPostponeHeader: typeof NEXT_DID_POSTPONE_HEADER
    contentTypeHeader: typeof RSC_CONTENT_TYPE_HEADER
    varyHeader: string
    prefetchHeader: typeof NEXT_ROUTER_PREFETCH_HEADER
    suffix: typeof RSC_SUFFIX
    prefetchSegmentHeader: typeof NEXT_ROUTER_SEGMENT_PREFETCH_HEADER
    prefetchSegmentDirSuffix: typeof RSC_SEGMENTS_DIR_SUFFIX
    prefetchSegmentSuffix: typeof RSC_SEGMENT_SUFFIX

    /**
     * Whether the client param parsing is enabled. This is automatically enabled when
     * cacheComponents is enabled.
     */
    clientParamParsing: boolean

    /**
     * The origins that are allowed to write the rewritten headers when
     * performing a non-relative rewrite. When undefined, no non-relative
     * rewrites will get the rewrite headers.
     */
    clientParamParsingOrigins: string[] | undefined
    dynamicRSCPrerender: boolean
  }
  rewriteHeaders: {
    pathHeader: typeof NEXT_REWRITTEN_PATH_HEADER
    queryHeader: typeof NEXT_REWRITTEN_QUERY_HEADER
  }
  skipProxyUrlNormalize?: boolean
  caseSensitive?: boolean
  /**
   * `experimental.acceptMarkdown`: the prerendered page paths (without
   * basePath) that have a Markdown alternate at their `.md` URL. Used by the
   * router to recognize those URLs; adapters get the alternates as
   * prerender outputs and the generated `beforeFiles` rewrites.
   */
  markdownAlternates?: string[]
  /**
   * User-configured deployment ID for skew protection.
   */
  deploymentId?: string
  /**
   * Configuration related to Partial Prerendering.
   */
  ppr?: {
    /**
     * The chained response for the PPR resume.
     */
    chain: {
      /**
       * The headers that will indicate to Next.js that the request is for a PPR
       * resume.
       */
      headers: Record<string, string>
    }
  }
}

function getCacheDir(distDir: string): string {
  const cacheDir = path.join(distDir, 'cache')
  if (ciEnvironment.isCI && !ciEnvironment.hasNextSupport) {
    const hasCache = existsSync(cacheDir)

    if (!hasCache) {
      // Intentionally not piping to stderr which is what `Log.warn` does in case people fail in CI when
      // stderr is detected.
      console.log(
        `${Log.prefixes.warn} No build cache found. Please configure build caching for faster rebuilds. Read more: https://nextjs.org/docs/messages/no-cache`
      )
    }
  }
  return cacheDir
}

async function writeFileUtf8(filePath: string, content: string): Promise<void> {
  await fs.writeFile(filePath, content, 'utf-8')
}

function readFileUtf8(filePath: string): Promise<string> {
  return fs.readFile(filePath, 'utf8')
}

async function writeManifest<T extends object>(
  filePath: string,
  manifest: T
): Promise<void> {
  await writeFileUtf8(filePath, formatManifest(manifest))
}

async function readManifest<T extends object>(filePath: string): Promise<T> {
  return JSON.parse(await readFileUtf8(filePath))
}

async function writePrerenderManifest<
  T extends Pick<
    PrerenderManifest | PrerenderManifestRuntime,
    'routes' | 'dynamicRoutes'
  >,
>(manifestPath: string, manifest: T): Promise<void> {
  // Sort for deterministic outputs
  manifest.routes = sortPagesObject(manifest.routes)
  manifest.dynamicRoutes = sortPagesObject(manifest.dynamicRoutes)
  await writeManifest(manifestPath, manifest)
}
async function writeClientSsgManifest(
  prerenderManifest: DeepReadonly<PrerenderManifest>,
  {
    buildId,
    distDir,
    locales,
  }: {
    buildId: string
    distDir: string
    locales: readonly string[] | undefined
  }
) {
  const ssgPages = new Set<string>(
    [
      ...Object.entries(prerenderManifest.routes)
        // Filter out dynamic routes
        .filter(([, { srcRoute }]) => srcRoute == null)
        .map(([route]) => normalizeLocalePath(route, locales).pathname),
      ...Object.keys(prerenderManifest.dynamicRoutes),
    ].sort()
  )

  const clientSsgManifestContent = `self.__SSG_MANIFEST=${devalue(
    ssgPages
  )};self.__SSG_MANIFEST_CB&&self.__SSG_MANIFEST_CB()`

  let ssgManifestPath = path.join(
    CLIENT_STATIC_FILES_PATH,
    buildId,
    '_ssgManifest.js'
  )
  await writeFileUtf8(
    path.join(distDir, ssgManifestPath),
    clientSsgManifestContent
  )
}

export interface FunctionsConfigManifest {
  version: number
  functions: Record<
    string,
    {
      maxDuration?: number | undefined
      regions?: string[] | string
      matchers?: Array<{
        regexp: string
        originalSource: string
        has?: Rewrite['has']
        missing?: Rewrite['has']
      }>
    } & (
      | { runtime?: 'nodejs'; nativeEntry?: never }
      | { runtime: 'go'; nativeEntry: string }
    )
  >
}

async function writeFunctionsConfigManifest(
  distDir: string,
  manifest: FunctionsConfigManifest
): Promise<void> {
  let sortedManifest: FunctionsConfigManifest = {
    version: manifest.version,
    functions: Object.fromEntries(
      Object.entries(manifest.functions).sort(([a], [b]) => a.localeCompare(b))
    ),
  }
  await writeManifest(
    path.join(distDir, SERVER_DIRECTORY, FUNCTIONS_CONFIG_MANIFEST),
    sortedManifest
  )
}

export interface RequiredServerFilesManifest {
  version: number
  config: NextConfigRuntime
  appDir: string
  relativeAppDir: string
  files: string[]
  ignore: string[]
}

async function writeRequiredServerFilesManifest(
  distDir: string,
  requiredServerFiles: RequiredServerFilesManifest
) {
  await writeManifest(
    path.join(distDir, SERVER_FILES_MANIFEST + '.json'),
    requiredServerFiles
  )
  await writeFileUtf8(
    path.join(distDir, SERVER_FILES_MANIFEST + '.js'),
    `self.__SERVER_FILES_MANIFEST=${formatManifest(requiredServerFiles)}`
  )
}

async function writeImagesManifest(
  distDir: string,
  config: NextConfigComplete
): Promise<void> {
  const images = { ...config.images }
  const { deviceSizes, imageSizes } = images
  // TODO(as-any): pre-existing cast, not yet reviewed
  // eslint-disable-next-line @next/internal/no-as-any
  ;(images as any).sizes = [...deviceSizes, ...imageSizes]

  // By default, remotePatterns will allow no remote images ([])
  images.remotePatterns = (config?.images?.remotePatterns || []).map((p) => ({
    // Modifying the manifest should also modify matchRemotePattern()
    protocol: p.protocol?.replace(/:$/, '') as 'http' | 'https' | undefined,
    hostname: makeRe(p.hostname).source,
    port: p.port,
    pathname: makeRe(p.pathname ?? '**', { dot: true }).source,
    search: p.search,
  }))

  // By default, localPatterns will allow all local images (undefined)
  if (config?.images?.localPatterns) {
    images.localPatterns = config.images.localPatterns.map((p) => ({
      // Modifying the manifest should also modify matchLocalPattern()
      pathname: makeRe(p.pathname ?? '**', { dot: true }).source,
      search: p.search,
    }))
  }

  await writeManifest(path.join(distDir, IMAGES_MANIFEST), {
    version: 1,
    images,
  })
}

const STANDALONE_DIRECTORY = 'standalone' as const

async function traceStandaloneSwitchyard(distDir: string) {
  const { findSwitchyardBinary, getSwitchyardBinaryName } =
    require('../server/lib/switchyard-binary') as typeof import('../server/lib/switchyard-binary')
  const name = getSwitchyardBinaryName(process.platform, process.arch)
  if (!name) return

  const binary = findSwitchyardBinary({
    // Do not bake a runtime-only override into the build.
    env: { NODE_ENV: process.env.NODE_ENV },
    platform: process.platform,
    arch: process.arch,
    exists: existsSync,
  })
  if ('error' in binary) return

  const binaryDir = path.join(distDir, 'switchyard')
  await fs.mkdir(binaryDir, { recursive: true })
  await fs.copyFile(binary.path, path.join(binaryDir, name))

  // Stage only the executable for the build's platform. This is shared by
  // both bundlers, and avoids tracing the SWC package or its symlinks.
  const tracePath = path.join(distDir, 'next-server.js.nft.json')
  const serverTrace: import('./nft').NftJson = JSON.parse(
    await fs.readFile(tracePath, 'utf8')
  )
  const relativeBinaryPath = `switchyard/${name}`
  if (!serverTrace.files.includes(relativeBinaryPath)) {
    // Append without shifting Turbopack's indexed hashes or symlinks.
    serverTrace.files.push(relativeBinaryPath)
    serverTrace.fileHashes?.push(null)
    await fs.writeFile(tracePath, JSON.stringify(serverTrace))
  }
}

async function writeStandaloneDirectory(
  nextBuildSpan: Span,
  distDir: string,
  pageKeys: { pages: string[]; app: string[] | undefined },
  appPageKeys: string[] | undefined,
  outputFileTracingRoot: string,
  requiredServerFiles: RequiredServerFilesManifest,
  middlewareManifest: MiddlewareManifest,
  middlewareConfig: FunctionsConfigManifest['functions'][string] | undefined,
  hasInstrumentationHook: boolean,
  staticPages: Set<string>,
  loadedEnvFiles: LoadedEnvFiles,
  appDir: string | undefined
) {
  await nextBuildSpan
    .traceChild('write-standalone-directory')
    .traceAsyncFn(async () => {
      await traceStandaloneSwitchyard(distDir)
      await copyTracedFiles(
        // requiredServerFiles.appDir Refers to the application directory, not App Router.
        requiredServerFiles.appDir,
        distDir,
        pageKeys.pages,
        appPageKeys,
        outputFileTracingRoot,
        requiredServerFiles.config,
        middlewareManifest,
        middlewareConfig,
        hasInstrumentationHook,
        staticPages
      )

      for (const file of [
        ...requiredServerFiles.files,
        path.join(
          requiredServerFiles.config.distDir,
          SERVER_FILES_MANIFEST + '.json'
        ),
        ...loadedEnvFiles.reduce<string[]>((acc, envFile) => {
          if (['.env', '.env.production'].includes(envFile.path)) {
            acc.push(envFile.path)
          }
          return acc
        }, []),
      ]) {
        // requiredServerFiles.appDir Refers to the application directory, not App Router.
        const filePath = path.join(requiredServerFiles.appDir, file)
        const outputPath = path.join(
          distDir,
          STANDALONE_DIRECTORY,
          path.relative(outputFileTracingRoot, filePath)
        )
        await fs.mkdir(path.dirname(outputPath), {
          recursive: true,
        })
        await fs.copyFile(filePath, outputPath)
      }

      if (middlewareConfig) {
        const middlewareEntry =
          middlewareConfig.runtime === 'go'
            ? middlewareConfig.nativeEntry
            : 'middleware.js'
        const middlewareOutput = path.join(
          distDir,
          STANDALONE_DIRECTORY,
          path.relative(outputFileTracingRoot, distDir),
          SERVER_DIRECTORY,
          middlewareEntry
        )

        await fs.mkdir(path.dirname(middlewareOutput), { recursive: true })
        await fs.copyFile(
          path.join(distDir, SERVER_DIRECTORY, middlewareEntry),
          middlewareOutput
        )
      }

      const excludeNftFilter = (filePath: string) =>
        !filePath.endsWith('.nft.json')

      const originalPagesDir = path.join(distDir, SERVER_DIRECTORY, 'pages')

      if (existsSync(originalPagesDir)) {
        await recursiveCopy(
          originalPagesDir,
          path.join(
            distDir,
            STANDALONE_DIRECTORY,
            path.relative(outputFileTracingRoot, distDir),
            SERVER_DIRECTORY,
            'pages'
          ),
          { overwrite: true, filter: excludeNftFilter }
        )
      }

      const responseCacheDir = path.join(
        distDir,
        SERVER_DIRECTORY,
        ROUTE_CACHE_DIRECTORY
      )
      if (existsSync(responseCacheDir)) {
        await recursiveCopy(
          responseCacheDir,
          path.join(
            distDir,
            STANDALONE_DIRECTORY,
            path.relative(outputFileTracingRoot, distDir),
            SERVER_DIRECTORY,
            ROUTE_CACHE_DIRECTORY
          ),
          { overwrite: true }
        )
      }

      if (appDir) {
        const originalServerApp = path.join(distDir, SERVER_DIRECTORY, 'app')
        if (existsSync(originalServerApp)) {
          await recursiveCopy(
            originalServerApp,
            path.join(
              distDir,
              STANDALONE_DIRECTORY,
              path.relative(outputFileTracingRoot, distDir),
              SERVER_DIRECTORY,
              'app'
            ),
            { overwrite: true, filter: excludeNftFilter }
          )
        }

        // `experimental.acceptMarkdown` alternates are read at runtime from
        // outside `server/app`, so they aren't traced.
        const originalMarkdown = path.join(distDir, MARKDOWN_ARTIFACT_DIRECTORY)
        if (existsSync(originalMarkdown)) {
          await recursiveCopy(
            originalMarkdown,
            path.join(
              distDir,
              STANDALONE_DIRECTORY,
              path.relative(outputFileTracingRoot, distDir),
              MARKDOWN_ARTIFACT_DIRECTORY
            ),
            { overwrite: true }
          )
        }
      }
    })
}

function getNumberOfWorkers(config: NextConfigComplete, maxTasks?: number) {
  let workers: number

  if (
    config.experimental.cpus &&
    config.experimental.cpus !== defaultConfig.experimental!.cpus
  ) {
    // If it's not set to the default, it's a user override
    workers = config.experimental.cpus
  } else if (config.experimental.memoryBasedWorkersCount) {
    workers = Math.max(
      Math.min(config.experimental.cpus || 1, Math.floor(os.freemem() / 1e9)),
      // enforce a minimum of 4 workers
      4
    )
  } else if (config.experimental.cpus) {
    workers = config.experimental.cpus
  } else {
    // Fall back to 4 workers if a count is not specified
    workers = 4
  }

  // Cap workers to one more than the number of tasks.
  // Tasks can be passed to avoid over-allocating workers.
  if (maxTasks !== undefined && maxTasks > 0) {
    workers = Math.min(workers, maxTasks + 1)
  }

  return Math.max(workers, 1)
}

const staticWorkerPath = require.resolve('./worker')
const staticWorkerExposedMethods = [
  'hasCustomGetInitialProps',
  'isPageStatic',
  'getDefinedNamedExports',
  'exportPages',
  'exportPagesAdaptive',
] as const
export type StaticWorker = typeof import('./worker') & Worker
export function createStaticWorker(
  config: NextConfigComplete,
  options: {
    numberOfWorkers: number
    debuggerPortOffset: number
    progress?: {
      run: () => void
      clear: () => void
    }
    /**
     * Settles once Turbopack has released its memory (see
     * `recoverMemoryAfterWorkerKill`). Defaults to already settled.
     */
    pendingShutdown?: Promise<unknown>
    /**
     * How many worker kills may still be recovered from. Share one between
     * the static workers of a build. Defaults to a new budget.
     */
    workerKillBudget?: WorkerKillBudget
    /** Spawn the worker processes through this fork server */
    forkServer?: ForkServer
  }
): StaticWorker {
  const {
    numberOfWorkers,
    debuggerPortOffset,
    progress,
    pendingShutdown = Promise.resolve(),
    workerKillBudget = createWorkerKillBudget(),
    forkServer,
  } = options
  const memoryOptions = getStaticWorkerMemoryOptions({
    enabled: isStaticWorkerKillRecoveryEnabled(config.experimental),
    recover: () => recoverMemoryAfterWorkerKill({ pendingShutdown }),
    budget: workerKillBudget,
  })
  return new Worker(staticWorkerPath, {
    workerName: 'Next.js static worker',
    maxWorkers: numberOfWorkers,
    forkServer,
    onActivity: () => {
      progress?.run()
    },
    onActivityAbort: () => {
      progress?.clear()
    },
    debuggerPortOffset,
    enableSourceMaps: config.enablePrerenderSourceMaps,
    // remove --max-old-space-size flag as it can cause memory issues.
    isolatedMemory: true,
    enableWorkerThreads: config.experimental.workerThreads,
    exposedMethods: staticWorkerExposedMethods,
    workerKillRecovery: memoryOptions.workerKillRecovery,
    ...(config.experimental.staticGenerationAdaptive
      ? {
          // Pin each adaptive scheduler slot to one worker, so a slot's
          // follow-up steps reach the worker holding its in-flight pages.
          getWorkerSlot: (method: string, args: readonly unknown[]) =>
            method === 'exportPagesAdaptive'
              ? (args[0] as { slot: number }).slot
              : undefined,
        }
      : undefined),
    forkOptions: {
      env: {
        ...memoryOptions.env,
        ...(process.env.NEXT_CPU_PROF
          ? {
              NEXT_CPU_PROF: '1',
              NEXT_CPU_PROF_DIR: process.env.NEXT_CPU_PROF_DIR,
              __NEXT_PRIVATE_CPU_PROFILE: 'build-static-worker',
            }
          : undefined),
        // worker.ts copies this value into globalThis.NEXT_CLIENT_ASSET_SUFFIX
        __NEXT_PRERENDER_CLIENT_ASSET_SUFFIX:
          config.supportsImmutableAssets || !config.deploymentId
            ? ''
            : `?dpl=${config.deploymentId}`,
        // Page-data collection loads precompiled app-render bundles, which select
        // the scheduler at module initialization, before prerendering starts.
        __NEXT_SEQUENTIAL_TASK_SCHEDULING:
          config.experimental.sequentialTaskScheduling ?? 'unstable_timer',
      },
    },
  }) as StaticWorker
}

async function writeFullyStaticExport(
  config: NextConfigComplete,
  dir: string,
  enabledDirectories: NextEnabledDirectories,
  configOutDir: string,
  nextBuildSpan: Span,
  appDirOnly: boolean,
  bundler: Bundler,
  staticWorkerOptions: {
    pendingShutdown: Promise<unknown>
    workerKillBudget: WorkerKillBudget
    forkServer: ForkServer | undefined
  }
  // TODO: Reusing the worker seems to break finding if it's `.html` or a JS page.
  // Because writeFullyStaticExport is called after `exportApp` has been called before
  // worker: StaticWorker | undefined
): Promise<void> {
  const exportApp = (require('../export') as typeof import('../export'))
    .default as typeof import('../export').default

  await exportApp(
    dir,
    {
      buildExport: false,
      nextConfig: config,
      enabledDirectories,
      silent: true,
      outdir: path.join(dir, configOutDir),
      numWorkers: getNumberOfWorkers(config),
      appDirOnly,
      bundler,
      ...staticWorkerOptions,
    },
    nextBuildSpan
    // worker
  )
}

async function getBuildId(
  isGenerateMode: boolean,
  distDir: string,
  nextBuildSpan: Span,
  config: NextConfigComplete
) {
  if (isGenerateMode) {
    return await fs.readFile(path.join(distDir, BUILD_ID_FILE), 'utf8')
  }
  if (config.deploymentId && !config.generateBuildId) {
    // Skew protection is enabled and NEXT_NAV_DEPLOYMENT_ID_HEADER will be used instead. Set a
    // constant but "random" string because various tools perform `.replace(escapedBuildId, ....)`
    // which would fail if this were something like "build-id" instead.
    return 'build-TfctsWXpff2fKS'
  }
  return await nextBuildSpan
    .traceChild('generate-buildid')
    .traceAsyncFn(() => generateBuildId(config.generateBuildId, nanoid))
}

export default async function build(
  dir: string,
  analyze = false,
  reactProductionProfiling = false,
  debugOutput = false,
  debugPrerender = false,
  noMangling = false,
  appDirOnly = false,
  bundler = Bundler.Turbopack,
  experimentalBuildMode: 'default' | 'compile' | 'generate' | 'generate-env',
  traceUploadUrl: string | undefined,
  debugBuildPathsPatterns: string[] | undefined,
  enabledFeatures: Record<string, unknown> = {}
): Promise<void> {
  const isCompileMode = experimentalBuildMode === 'compile'
  const isGenerateMode = experimentalBuildMode === 'generate'
  NextBuildContext.isCompileMode = isCompileMode
  NextBuildContext.analyze = analyze
  const buildStartTime = Date.now()
  let appType: RoutesManifest['appType']

  let loadedConfig: NextConfigComplete | undefined
  let pendingUpgradeNudge: Promise<void> | undefined
  let staticWorker: StaticWorker
  let staticWorkerForkServer: ForkServer | undefined
  // Turbopack compile warnings are deferred until after static generation.
  let deferredTurbopackWarnings: string[] | undefined
  const flushTurbopackWarnings = () => {
    if (deferredTurbopackWarnings && deferredTurbopackWarnings.length > 0) {
      console.warn(
        `${formatWarningsHeader(deferredTurbopackWarnings.length)}\n${deferredTurbopackWarnings.join('\n')}`
      )
    }
    deferredTurbopackWarnings = undefined
  }

  // A prerender early exit fails the build with a `NEXT_EXPORT_ERROR` that the
  // CLI prints after `build()` returns and then exits. For that case the
  // warnings are left to this exit hook so they follow the error message, as
  // they did when the failing worker printed it and exited the process itself.
  let deferWarningsToExit = false
  process.once('exit', () => flushTurbopackWarnings())

  try {
    const nextBuildSpan = trace('next-build', undefined, {
      buildMode: experimentalBuildMode,
      version: process.env.__NEXT_VERSION as string,
      ...enabledFeatures,
    })

    NextBuildContext.nextBuildSpan = nextBuildSpan
    NextBuildContext.dir = dir
    NextBuildContext.appDirOnly = appDirOnly
    NextBuildContext.reactProductionProfiling = reactProductionProfiling
    NextBuildContext.noMangling = noMangling
    NextBuildContext.debugPrerender = debugPrerender

    return await nextBuildSpan.traceAsyncFn(async () => {
      // attempt to load global env values so they are available in next.config.js
      const { loadedEnvFiles } = nextBuildSpan
        .traceChild('load-dotenv')
        .traceFn(() => loadEnvConfig(dir, false, Log))
      NextBuildContext.loadedEnvFiles = loadedEnvFiles

      // Log the version banner before loading the config just like `dev`
      logStartInfo({
        networkUrl: null,
        appUrl: null,
        envInfo: getEnvInfo(dir),
        logBundler: true,
      })

      const turborepoAccessTraceResult = new TurborepoAccessTraceResult()
      let experimentalFeatures: ConfiguredExperimentalFeature[] = []
      const config: NextConfigComplete = await nextBuildSpan
        .traceChild('load-next-config')
        .traceAsyncFn(() =>
          turborepoTraceAccess(
            () =>
              loadConfig(PHASE_PRODUCTION_BUILD, dir, {
                // Log for next.config loading process
                silent: false,
                reactProductionProfiling,
                debugPrerender,
                reportExperimentalFeatures(features) {
                  experimentalFeatures = features.toSorted(
                    ({ key: a }, { key: b }) => a.localeCompare(b)
                  )
                },
                bundler,
              }),
            turborepoAccessTraceResult
          )
        )
      loadedConfig = config

      // Without `experimental.allowDevelopmentBuild` (which `--debug-prerender`
      // also enables), the bundles inline `process.env.NODE_ENV` as
      // 'production'. A runtime value of 'development' makes modules that pick
      // an implementation at runtime (e.g. `module.compiled.js`) load
      // development builds next to the production ones (e.g. two copies of
      // React), which fails during prerendering. Changing the value here can't
      // fix it: `next.config` was already evaluated with it, and workers would
      // evaluate it again with a different value. Fail before compiling.
      // Other non-standard values only get the generic warning from the CLI.
      const nodeEnv = process.env.NODE_ENV
      if (
        nodeEnv === 'development' &&
        !config.experimental.allowDevelopmentBuild
      ) {
        const err = new Error(
          `"NODE_ENV" is set to "${nodeEnv}", but \`next build\` creates a production build. ` +
            `Remove NODE_ENV from the environment that runs \`next build\` (e.g. your shell, Dockerfile or CI settings). ` +
            `To create a development build instead, set NODE_ENV=development and enable \`experimental.allowDevelopmentBuild\`. ` +
            `Read more: https://nextjs.org/docs/messages/non-standard-node-env`
        ) as NextError
        err.code = 'NON_STANDARD_NODE_ENV_BUILD'
        throw err
      }

      // `experimental.acceptMarkdown` only generates alternates (and their
      // rewrites) for fully static pages. Other modes build normally and
      // serve HTML only.
      if (config.experimental.acceptMarkdown) {
        if (config.output === 'export') {
          Log.warn(
            "`experimental.acceptMarkdown` will not generate content for `output: 'export'`"
          )
        }
        if (config.cacheComponents) {
          Log.warn(
            '`experimental.acceptMarkdown` will not generate content for `cacheComponents`'
          )
        }
        if (config.experimental.mdxRs) {
          Log.warn(
            '`experimental.acceptMarkdown` will not generate content for MDX pages compiled with `experimental.mdxRs`'
          )
        }
      }

      // Resolve selective build paths now that the page extensions are known.
      const debugBuildPaths = debugBuildPathsPatterns
        ? await (async () => {
            const resolved = await resolveBuildPaths(
              debugBuildPathsPatterns,
              dir,
              config.pageExtensions
            )
            return { app: resolved.appPaths, pages: resolved.pagePaths }
          })()
        : undefined
      NextBuildContext.debugBuildPaths = debugBuildPaths

      // Validate deploymentId if provided
      if (config.deploymentId !== undefined) {
        if (typeof config.deploymentId !== 'string') {
          throw new Error(
            `Invalid \`deploymentId\` configuration: must be a string. See https://nextjs.org/docs/messages/deploymentid-not-a-string`
          )
        }
        if (!/^[a-zA-Z0-9_-]*$/.test(config.deploymentId)) {
          throw new Error(
            `Invalid \`deploymentId\` configuration: contains invalid characters. Only alphanumeric characters, hyphens, and underscores are allowed. See https://nextjs.org/docs/messages/deploymentid-invalid-characters`
          )
        }
      }

      // Reading the config can modify environment variables that influence the bundler selection.
      bundler = finalizeBundlerFromConfig(bundler)
      nextBuildSpan.setAttribute('bundler', getBundlerForTelemetry(bundler))

      const configOutDir = hasCustomExportOutput(config)
        ? config.distDir
        : 'out'
      const buildDistDir = getBuildDistDir(config)
      const distDir = path.join(dir, buildDistDir)
      NextBuildContext.distDir = distDir
      setGlobal('phase', PHASE_PRODUCTION_BUILD)
      setGlobal('distDir', distDir)

      // Check for build cache before initializing telemetry, because the
      // Telemetry constructor creates the cache directory in CI environments.
      const cacheDir = getCacheDir(distDir)

      // Initialize telemetry before installBindings so that SWC load failure
      // events are captured if native bindings fail to load.
      const telemetry = new Telemetry({ distDir })
      setGlobal('telemetry', telemetry)

      // Reuse the loaded config; ordinary builds do not load upgrade tooling.
      if (
        config.experimental.agentUpgrade === 'security' ||
        config.experimental.agentUpgrade === 'latest' ||
        config.experimental.agentUpgrade === 'experimental-future' ||
        process.env.__NEXT_AGENT_UPGRADE
      ) {
        const { nudgeUpgrade, getUpgradeContext } =
          require('../lib/upgrade/nudge') as typeof import('../lib/upgrade/nudge')
        const upgradeContext = getUpgradeContext(config)
        if (
          process.env.NEXT_PRIVATE_UPGRADE_BUILD_CHILD === '1' &&
          process.connected
        ) {
          // The CLI shows the menu; keep building instead of waiting for it.
          process.send!({
            nextUpgradeContext: upgradeContext,
            dir,
            telemetryDisabled: process.env.NEXT_TELEMETRY_DISABLED,
          })
        } else {
          // No menu (e.g. an agent): nudge in the background.
          pendingUpgradeNudge = nudgeUpgrade(
            dir,
            upgradeContext,
            'build',
            null,
            null,
            { telemetry, onNudgeId: null }
          ).then(() => {})
          void pendingUpgradeNudge.catch(() => {})
        }
      }

      // Install the native bindings early so we can have synchronous access later.
      await installBindings(config.experimental?.useWasmBinary)

      // Set up code frame renderer for error formatting
      const { installCodeFrameSupport } =
        require('../server/lib/install-code-frame') as typeof import('../server/lib/install-code-frame')
      installCodeFrameSupport()

      process.env.NEXT_DEPLOYMENT_ID = config.deploymentId || ''
      NextBuildContext.config = config

      const buildId = await getBuildId(
        isGenerateMode,
        distDir,
        nextBuildSpan,
        config
      )
      NextBuildContext.buildId = buildId

      if (experimentalBuildMode === 'generate-env') {
        if (bundler === Bundler.Turbopack) {
          Log.warn('generate-env is not needed with turbopack')
          return
        }
        Log.info('Inlining static env ...')
        await nextBuildSpan
          .traceChild('inline-static-env')
          .traceAsyncFn(async () => {
            await inlineStaticEnv({
              distDir,
              config,
            })
          })

        Log.info('Complete')
        return
      }

      // when using compile mode static env isn't inlined so we
      // need to populate in normal runtime env
      if (isCompileMode || isGenerateMode) {
        populateStaticEnv(config, config.deploymentId)
      }

      const customRoutes: CustomRoutes = await nextBuildSpan
        .traceChild('load-custom-routes')
        .traceAsyncFn(() => loadCustomRoutes(config))

      const { headers, onMatchHeaders, rewrites, redirects } = customRoutes
      const combinedRewrites: Rewrite[] = [
        ...rewrites.beforeFiles,
        ...rewrites.afterFiles,
        ...rewrites.fallback,
      ]
      const hasRewrites = combinedRewrites.length > 0
      NextBuildContext.hasRewrites = hasRewrites
      const distDirCreated = await nextBuildSpan
        .traceChild('create-dist-dir')
        .traceAsyncFn(async () => {
          try {
            await fs.mkdir(distDir, { recursive: true })
            return true
          } catch (err) {
            if (isError(err) && err.code === 'EPERM') {
              return false
            }
            throw err
          }
        })

      if (!distDirCreated || !(await isWriteable(distDir))) {
        throw new Error(
          '> Build directory is not writeable. https://nextjs.org/docs/messages/build-dir-not-writeable'
        )
      }

      // This leaks the lock file descriptor. That's okay, it'll be cleaned up by the OS upon
      // process exit.
      await Lockfile.acquireWithRetriesOrExit(
        path.join(distDir, 'lock'),
        'next build'
      )

      if (config.cleanDistDir && !isGenerateMode) {
        await nextBuildSpan
          .traceChild('clean')
          .traceAsyncFn(() =>
            recursiveDeleteSyncWithAsyncRetries(
              distDir,
              new Set(['cache', 'dev', 'diagnostics', 'lock', 'trace'])
            )
          )
      }

      const publicDir = path.join(dir, 'public')
      const { pagesDir, appDir } = findPagesDir(dir)

      if (pagesDir && appDir) {
        appType = 'hybrid'
      } else if (pagesDir) {
        appType = 'pages'
      } else if (appDir) {
        appType = 'app'
      }

      if (!appDirOnly && !pagesDir) {
        appDirOnly = true
      }

      NextBuildContext.pagesDir = pagesDir
      NextBuildContext.appDir = appDir

      const enabledDirectories: NextEnabledDirectories = {
        app: typeof appDir === 'string',
        pages: typeof pagesDir === 'string',
      }

      // Generate a random encryption key for this build.
      // This key is used to encrypt cross boundary values and can be used to generate hashes.
      const encryptionKey = await generateEncryptionKeyBase64({
        isBuild: true,
        distDir,
      })
      NextBuildContext.encryptionKey = encryptionKey

      const isSrcDir = path
        .relative(dir, pagesDir || appDir || '')
        .startsWith('src')
      const hasPublicDir = existsSync(publicDir)

      telemetry.record(
        eventCliSession(config, {
          webpackVersion: 5,
          cliCommand: 'build',
          isSrcDir,
          hasNowJson: !!(await findUp('now.json', { cwd: dir })),
          isCustomServer: null,
          turboFlag: bundler === Bundler.Turbopack,
          pagesDir: !!pagesDir,
          appDir: !!appDir,
        })
      )

      eventNextPlugins(path.resolve(dir)).then((events) =>
        telemetry.record(events)
      )

      eventSwcPlugins(path.resolve(dir), config).then((events) =>
        telemetry.record(events)
      )

      logExperimentalInfo({
        experimentalFeatures,
        cacheComponents: !!config.cacheComponents,
        partialPrefetching: config.partialPrefetching,
      })

      const typeCheckingOptions: Parameters<typeof startTypeChecking>[0] = {
        dir,
        appDir,
        pagesDir,
        telemetry,
        nextBuildSpan,
        config,
        cacheDir,
        debugBuildPaths,
      }

      if (appDir && 'exportPathMap' in config) {
        const errorMessage =
          'The "exportPathMap" configuration cannot be used with the "app" directory. Please use generateStaticParams() instead.'
        Log.error(errorMessage)
        await telemetry.flush()
        throw new Error(errorMessage)
      }

      const middlewareDetectionRegExp = new RegExp(
        `^${MIDDLEWARE_FILENAME}\\.(?:${config.pageExtensions.join('|')})$`
      )

      // proxy.go is only a convention file when Go routes are enabled, so an
      // unrelated Go file in the project root does not affect other apps.
      const proxyDetectionRegExp = new RegExp(
        `^${PROXY_FILENAME}\\.(?:${[
          ...config.pageExtensions,
          ...(config.experimental.goRoutes ? ['go'] : []),
        ].join('|')})$`
      )

      const instrumentationHookDetectionRegExp = new RegExp(
        `^${INSTRUMENTATION_HOOK_FILENAME}\\.(?:${config.pageExtensions.join(
          '|'
        )})$`
      )

      const rootDir = path.join((pagesDir || appDir)!, '..')
      const includes = [
        middlewareDetectionRegExp,
        proxyDetectionRegExp,
        instrumentationHookDetectionRegExp,
      ]

      const rootPaths = Array.from(await getFilesInDir(rootDir))
        .filter((file) => includes.some((include) => include.test(file)))
        .sort(sortByPageExts(config.pageExtensions))
        .map((file) => path.join(rootDir, file).replace(dir, ''))

      let instrumentationHookFilePath: string | undefined
      let proxyFilePath: string | undefined
      let middlewareFilePath: string | undefined

      for (const rootPath of rootPaths) {
        const { base: fileBase, dir: fileDir } = path.parse(rootPath)
        const fileBaseName = getConventionFileBaseName(fileBase)

        const normalizedFileDir = normalizePathSep(fileDir)
        const isAtConventionLevel =
          normalizedFileDir === '/' || normalizedFileDir === '/src'

        if (isAtConventionLevel && fileBaseName === MIDDLEWARE_FILENAME) {
          middlewareFilePath = rootPath
        }
        if (isAtConventionLevel && fileBaseName === PROXY_FILENAME) {
          // A Go proxy cannot be combined with a JavaScript one. Multiple
          // JavaScript Proxy files keep resolving to the last one.
          if (
            proxyFilePath &&
            (proxyFilePath.endsWith('.go') || rootPath.endsWith('.go'))
          )
            throw new Error(
              `Multiple Proxy files detected: ".${normalizePathSep(proxyFilePath)}" and ".${normalizePathSep(rootPath)}". Remove one of these files; Next.js supports a single Proxy file.`
            )
          proxyFilePath = rootPath
        }
        if (
          isAtConventionLevel &&
          fileBaseName === INSTRUMENTATION_HOOK_FILENAME
        ) {
          instrumentationHookFilePath = rootPath
        }
      }

      if (middlewareFilePath) {
        if (proxyFilePath) {
          const cwd = process.cwd()
          const absoluteProxyPath = path.join(rootDir, proxyFilePath)
          const absoluteMiddlewarePath = path.join(rootDir, middlewareFilePath)

          throw new Error(
            `Both ${MIDDLEWARE_FILENAME} file "./${path.relative(cwd, absoluteMiddlewarePath)}" and ${PROXY_FILENAME} file "./${path.relative(cwd, absoluteProxyPath)}" are detected. Please use "./${path.relative(cwd, absoluteProxyPath)}" only. Learn more: https://nextjs.org/docs/messages/middleware-to-proxy`
          )
        }
        Log.warnOnce(
          `The "${MIDDLEWARE_FILENAME}" file convention is deprecated. Please use "${PROXY_FILENAME}" instead.\n\n` +
            `  To migrate automatically, run:\n` +
            `  npx @next/codemod@canary middleware-to-proxy .\n\n` +
            `  Learn more: https://nextjs.org/docs/messages/middleware-to-proxy`
        )
      }

      const hasInstrumentationInject =
        (config.instrumentationInject?.length ?? 0) > 0
      const hasInstrumentationHook =
        Boolean(instrumentationHookFilePath) || hasInstrumentationInject
      const hasMiddlewareFile = Boolean(middlewareFilePath)
      const hasProxyFile = Boolean(proxyFilePath)

      NextBuildContext.hasInstrumentationHook = hasInstrumentationHook

      const previewProps: __ApiPreviewProps = await generatePreviewKeys({
        isBuild: true,
        distDir,
      })
      NextBuildContext.previewProps = previewProps

      const discovery = await nextBuildSpan
        .traceChild('discover-routes')
        .traceAsyncFn(() =>
          discoverRoutes({
            appDir,
            pagesDir,
            pageExtensions: config.pageExtensions,
            isDev: false,
            baseDir: dir,
            isSrcDir,
            appDirOnly,
            debugBuildPaths,
          })
        )

      // Update appDirOnly from discovery (may have changed if no pages found)
      appDirOnly = discovery.appDirOnly
      NextBuildContext.appDirOnly = appDirOnly

      const pagesPaths = discovery.pagesPaths

      NextBuildContext.mappedPages = discovery.mappedPages || {}
      NextBuildContext.mappedAppPages = discovery.mappedAppPages
      NextBuildContext.mappedAppDefaults = discovery.mappedAppDefaults
      NextBuildContext.mappedRootPaths = await nextBuildSpan
        .traceChild('create-root-mapping')
        .traceAsyncFn(() =>
          createPagesMapping({
            isDev: false,
            pageExtensions: config.pageExtensions,
            // The stub loads the project's instrumentation file, so don't
            // create a separate entry for it when instrumentation is injected.
            pagePaths: hasInstrumentationInject
              ? rootPaths.filter(
                  (rootPath) =>
                    !instrumentationHookDetectionRegExp.test(
                      path.basename(rootPath)
                    )
                )
              : rootPaths,
            pagesType: PAGE_TYPES.ROOT,
            pagesDir,
            appDir,
            appDirOnly,
          })
        )
      if (hasInstrumentationInject) {
        // The stub chains the project's instrumentation file after the
        // injected entries, so it replaces that file as the entry.
        NextBuildContext.mappedRootPaths[`/${INSTRUMENTATION_HOOK_FILENAME}`] =
          INSTRUMENTATION_INJECT_STUB_PATH
      }

      const {
        pageRoutes,
        pageApiRoutes,
        appRoutes,
        appRouteHandlers,
        layoutRoutes,
        slots,
      } = discovery

      const pagesPageKeys = Object.keys(NextBuildContext.mappedPages)

      const conflictingAppPagePaths: [pagePath: string, appPath: string][] = []
      const appPageKeys = new Set<string>()

      // Discovery produces the entries we ask the compiler to build. Keep this
      // input separate from the entries the compiler actually emits.
      let discoveredAppPageKeys: string[] | undefined
      let emittedAppPageKeys: string[] | undefined
      if (discovery.mappedAppPages) {
        discoveredAppPageKeys = Object.keys(discovery.mappedAppPages)
        for (const appKey of discoveredAppPageKeys) {
          const normalizedAppPageKey = normalizeAppPath(appKey)
          const pagePath = NextBuildContext.mappedPages[normalizedAppPageKey]
          if (pagePath) {
            const appPath = discovery.mappedAppPages[appKey]
            conflictingAppPagePaths.push([
              pagePath.replace(/^private-next-pages/, 'pages'),
              appPath.replace(/^private-next-app-dir/, 'app'),
            ])
          }
          appPageKeys.add(normalizedAppPageKey)
        }
      }

      const appPaths = Array.from(appPageKeys)
      const totalAppPagesCount = appPaths.length
      const mappedPages = NextBuildContext.mappedPages
      const mappedAppPages = NextBuildContext.mappedAppPages

      // Validate that the app paths are valid. This is currently duplicating
      // the logic from packages/next/src/shared/lib/router/utils/sorted-routes.ts
      // but is instead specifically focused on code that can be shared
      // eventually with the development code.
      validateAppPaths(appPaths)

      // Interception routes are modelled as beforeFiles rewrites
      rewrites.beforeFiles.push(
        ...generateInterceptionRoutesRewrites(appPaths, config.basePath)
      )

      NextBuildContext.rewrites = rewrites

      const pageKeys = {
        pages: pagesPageKeys,
        app: appPaths.length > 0 ? appPaths : undefined,
      }

      await nextBuildSpan
        .traceChild('generate-route-types')
        .traceAsyncFn(async () => {
          const routeTypesFilePath = path.join(distDir, 'types', 'routes.d.ts')
          const validatorFilePath = path.join(distDir, 'types', 'validator.ts')
          const cacheLifeFilePath = path.join(
            distDir,
            'types',
            'cache-life.d.ts'
          )
          await mkdir(path.dirname(routeTypesFilePath), { recursive: true })

          const routeTypesManifest = await createRouteTypesManifest({
            dir,
            pageRoutes,
            appRoutes,
            appRouteHandlers,
            pageApiRoutes,
            layoutRoutes,
            slots,
            redirects: config.redirects,
            rewrites: config.rewrites,
            validatorFilePath,
          })

          await writeRouteTypesManifest(
            routeTypesManifest,
            routeTypesFilePath,
            config
          )
          await writeValidatorFile(
            routeTypesManifest,
            validatorFilePath,
            Boolean(config.experimental.strictRouteTypes)
          )
          writeCacheLifeTypes(config.cacheLife, cacheLifeFilePath)

          await writeRootParamsTypes(
            routeTypesManifest,
            path.join(distDir, 'types', 'root-params.d.ts')
          )
          // The TypeScript CLI type check includes every file in tsconfig,
          // so types left behind by a stopped `next dev` would fail it after
          // routes are moved or deleted. `next dev` writes below the
          // configured `distDir`, which can differ from the build output with
          // `output: 'export'`.
          await removeStaleDevTypes({
            distDirRoot: path.join(dir, config.distDirRoot),
          })
        })

      // Turbopack already handles conflicting app and page routes.
      if (bundler !== Bundler.Turbopack) {
        const numConflictingAppPaths = conflictingAppPagePaths.length
        if (mappedAppPages && numConflictingAppPaths > 0) {
          const errorMessage = `Conflicting app and page file${
            numConflictingAppPaths === 1 ? ' was' : 's were'
          } found, please remove the conflicting files to continue:`
          Log.error(errorMessage)
          for (const [pagePath, appPath] of conflictingAppPagePaths) {
            Log.error(`  "${pagePath}" - "${appPath}"`)
          }
          await telemetry.flush()
          throw new Error(errorMessage)
        }
      }

      const conflictingPublicFiles: string[] = []
      const hasPages404 = mappedPages['/404']?.startsWith(PAGES_DIR_ALIAS)
      const hasApp404 = !!mappedAppPages?.[UNDERSCORE_NOT_FOUND_ROUTE_ENTRY]
      const hasAppGlobalError =
        !!mappedAppPages?.[UNDERSCORE_GLOBAL_ERROR_ROUTE_ENTRY]
      const hasCustomErrorPage =
        mappedPages['/_error']?.startsWith(PAGES_DIR_ALIAS)

      // Check if there are any user pages (non-reserved pages) in the pages router
      const hasUserPagesRoutes = Object.keys(mappedPages).some(
        (route) => !isReservedPage(route)
      )

      if (hasPublicDir) {
        const hasPublicUnderScoreNextDir = existsSync(
          path.join(publicDir, '_next')
        )
        if (hasPublicUnderScoreNextDir) {
          throw new Error(PUBLIC_DIR_MIDDLEWARE_CONFLICT)
        }
      }

      await nextBuildSpan
        .traceChild('public-dir-conflict-check')
        .traceAsyncFn(async () => {
          // Check if pages conflict with files in `public`
          // Only a page of public file can be served, not both.
          for (const page in mappedPages) {
            const hasPublicPageFile = await fileExists(
              path.join(publicDir, page === '/' ? '/index' : page),
              FileType.File
            )
            if (hasPublicPageFile) {
              conflictingPublicFiles.push(page)
            }
          }

          const numConflicting = conflictingPublicFiles.length

          if (numConflicting) {
            throw new Error(
              `Conflicting public and page file${
                numConflicting === 1 ? ' was' : 's were'
              } found. https://nextjs.org/docs/messages/conflicting-public-file-page\n${conflictingPublicFiles.join(
                '\n'
              )}`
            )
          }
        })

      const nestedReservedPages = pageKeys.pages.filter((page) => {
        return (
          page.match(/\/(_app|_document|_error)$/) && path.dirname(page) !== '/'
        )
      })

      if (nestedReservedPages.length) {
        Log.warn(
          `The following reserved Next.js pages were detected not directly under the pages directory:\n` +
            nestedReservedPages.join('\n') +
            `\nSee more info here: https://nextjs.org/docs/messages/nested-reserved-page\n`
        )
      }

      const restrictedRedirectPaths = ['/_next'].map((p) =>
        config.basePath ? `${config.basePath}${p}` : p
      )

      const isAppCacheComponentsEnabled = Boolean(config.cacheComponents)
      const isAuthInterruptsEnabled = Boolean(
        config.experimental.authInterrupts
      )
      const isAppPPREnabled = isAppCacheComponentsEnabled

      const routesManifestPath = path.join(distDir, ROUTES_MANIFEST)

      // Generate the routes manifest using the extracted helper
      const { routesManifest, dynamicRoutes, sourcePages } = nextBuildSpan
        .traceChild('generate-routes-manifest')
        .traceFn(() =>
          generateRoutesManifest({
            appType,
            pageKeys,
            config,
            redirects,
            headers,
            onMatchHeaders,
            rewrites,
            restrictedRedirectPaths,
            isAppPPREnabled,
            deploymentId: config.deploymentId,
          })
        )

      // For pages directory, we run type checking after route collection but before build.
      if (!appDir && !isCompileMode) {
        await startTypeChecking(typeCheckingOptions)
      }

      let clientRouterFilters:
        | undefined
        | ReturnType<typeof createClientRouterFilter>

      if (config.experimental.clientRouterFilter) {
        const nonInternalRedirects = (
          customRoutes.originalRedirects || []
        ).filter((r) => !r.internal)
        clientRouterFilters = createClientRouterFilter(
          [...appPaths],
          config.experimental.clientRouterFilterRedirects
            ? nonInternalRedirects
            : [],
          config.experimental.clientRouterFilterAllowedRate
        )
        NextBuildContext.clientRouterFilters = clientRouterFilters
      }

      // Ensure commonjs handling is used for files in the distDir (generally .next)
      // Files outside of the distDir can be "type": "module"
      // Turbopack writes this file itself when creating the project.
      if (bundler !== Bundler.Turbopack) {
        await writeFileUtf8(
          path.join(distDir, 'package.json'),
          '{"type": "commonjs"}'
        )
      }

      // These are written to distDir, so they need to come after creating and cleaning distDr.
      await recordFrameworkVersion(process.env.__NEXT_VERSION as string)
      await updateBuildDiagnostics({
        buildStage: 'start',
      })

      const outputFileTracingRoot = config.outputFileTracingRoot || dir

      const pagesManifestPath = path.join(
        distDir,
        SERVER_DIRECTORY,
        PAGES_MANIFEST
      )

      let buildTraceContext: undefined | BuildTraceContext
      let buildTracesPromise: Promise<any> | undefined = undefined

      // If there's has a custom webpack config and disable the build worker.
      // Otherwise respect the option if it's set.
      const useBuildWorker =
        config.experimental.webpackBuildWorker ||
        (config.experimental.webpackBuildWorker === undefined &&
          !config.webpack)
      const runServerAndEdgeInParallel =
        config.experimental.parallelServerCompiles
      const collectServerBuildTracesInParallel =
        config.experimental.parallelServerBuildTraces ||
        (config.experimental.parallelServerBuildTraces === undefined &&
          isCompileMode)

      nextBuildSpan.setAttribute(
        'has-custom-webpack-config',
        String(!!config.webpack)
      )
      nextBuildSpan.setAttribute('use-build-worker', String(useBuildWorker))

      if (
        !useBuildWorker &&
        (runServerAndEdgeInParallel || collectServerBuildTracesInParallel)
      ) {
        throw new Error(
          'The "parallelServerBuildTraces" and "parallelServerCompiles" options may only be used when build workers can be used. Read more: https://nextjs.org/docs/messages/parallel-build-without-worker'
        )
      }

      // #region Compile

      Log.info('Creating an optimized production build ...')
      traceMemoryUsage('Starting build', nextBuildSpan)

      await updateBuildDiagnostics({
        buildStage: 'compile',
        buildOptions: {
          useBuildWorker: String(useBuildWorker),
        },
      })

      let shutdownPromise = Promise.resolve()
      // Static workers killed (possibly by the OOM killer) during this build
      // share one recovery budget, across all static worker pools.
      const workerKillBudget = createWorkerKillBudget()
      if (!isGenerateMode) {
        if (bundler === Bundler.Turbopack) {
          if (config.experimental.goRoutes) {
            await ensureGoSdk(goSdkOptions(dir, distDir, config))
          }
          // Turbopack compiles in this process, so its heap is large once
          // the static workers are spawned. Forking it then is slow: the
          // kernel copies and later tears down its page tables, and the
          // copy-on-write faults it causes slow down the threads that are
          // still running (e.g. Turbopack persisting its cache). Start a small
          // fork server now, while this process is still small, to spawn
          // the static workers later. The workers are still spawned on
          // demand, at the same time as before.
          //
          // Not needed on Windows, which doesn't fork processes, for `compile`
          // mode, which doesn't use the static worker, or for worker threads,
          // which aren't forked. Skipped with
          // `memoryBasedWorkersCount` and `runAfterProductionCompile` to keep
          // their memory and environment behavior exactly as before.
          if (
            process.platform !== 'win32' &&
            !isCompileMode &&
            !config.experimental.workerThreads &&
            !config.experimental.memoryBasedWorkersCount &&
            !config.compiler?.runAfterProductionCompile
          ) {
            staticWorkerForkServer = nextBuildSpan
              .traceChild('start-static-worker-fork-server')
              .traceFn(() => ForkServer.start())
          }
          const {
            duration: compilerDuration,
            shutdownPromise: p,
            warnings,
            ...rest
          } = await turbopackBuild(telemetry)
          shutdownPromise = p
          deferredTurbopackWarnings = warnings
          traceMemoryUsage('Finished build', nextBuildSpan)

          buildTraceContext = rest.buildTraceContext

          const durationString = durationToString(compilerDuration)
          Log.event(`Compiled successfully in ${durationString}`)

          telemetry.record(
            eventBuildCompleted(pagesPaths, {
              bundler: 'turbopack',
              durationInSeconds: Math.round(compilerDuration),
              totalAppPagesCount,
            })
          )
        } else {
          if (
            runServerAndEdgeInParallel ||
            collectServerBuildTracesInParallel
          ) {
            let durationInSeconds = 0

            await updateBuildDiagnostics({
              buildStage: 'compile-server',
            })

            const serverBuildPromise = webpackBuild(useBuildWorker, [
              'server',
            ]).then((res) => {
              traceMemoryUsage('Finished server compilation', nextBuildSpan)
              buildTraceContext = res.buildTraceContext
              durationInSeconds += res.duration

              if (collectServerBuildTracesInParallel) {
                const buildTraceWorker = new Worker(
                  require.resolve('./collect-build-traces'),
                  {
                    workerName: 'Next.js build trace worker',
                    maxWorkers: 1,
                    exposedMethods: ['collectBuildTraces'],
                    forkOptions: process.env.NEXT_CPU_PROF
                      ? {
                          env: {
                            NEXT_CPU_PROF: '1',
                            NEXT_CPU_PROF_DIR: process.env.NEXT_CPU_PROF_DIR,
                            __NEXT_PRIVATE_CPU_PROFILE: 'build-trace-worker',
                          },
                        }
                      : undefined,
                  }
                ) as Worker & typeof import('./collect-build-traces')

                buildTracesPromise = nextBuildSpan
                  .traceChild('collect-build-traces')
                  .traceAsyncFn(() => {
                    return buildTraceWorker
                      .collectBuildTraces({
                        dir,
                        config,
                        distDir,
                        // Serialize Map as this is sent to the worker.
                        edgeRuntimeRoutes: collectRoutesUsingEdgeRuntime(
                          new Map()
                        ),
                        staticPages: [],
                        buildTraceContext,
                        outputFileTracingRoot,
                      })
                      .catch((err) => {
                        console.error(err)
                        throw err
                      })
                  })
              }
            })
            if (!runServerAndEdgeInParallel) {
              await serverBuildPromise
              await updateBuildDiagnostics({
                buildStage: 'webpack-compile-edge-server',
              })
            }

            const edgeBuildPromise = webpackBuild(useBuildWorker, [
              'edge-server',
            ]).then((res) => {
              durationInSeconds += res.duration
              traceMemoryUsage(
                'Finished edge-server compilation',
                nextBuildSpan
              )
            })
            if (runServerAndEdgeInParallel) {
              await serverBuildPromise
              await updateBuildDiagnostics({
                buildStage: 'webpack-compile-edge-server',
              })
            }
            await edgeBuildPromise

            await updateBuildDiagnostics({
              buildStage: 'webpack-compile-client',
            })

            await webpackBuild(useBuildWorker, ['client']).then((res) => {
              durationInSeconds += res.duration
              traceMemoryUsage('Finished client compilation', nextBuildSpan)
            })

            const durationString = durationToString(durationInSeconds)
            Log.event(`Compiled successfully in ${durationString}`)

            telemetry.record(
              eventBuildCompleted(pagesPaths, {
                bundler: getBundlerForTelemetry(bundler),
                durationInSeconds,
                totalAppPagesCount,
              })
            )
          } else {
            const { duration: compilerDuration, ...rest } = await webpackBuild(
              useBuildWorker,
              null
            )
            traceMemoryUsage('Finished build', nextBuildSpan)

            buildTraceContext = rest.buildTraceContext

            telemetry.record(
              eventBuildCompleted(pagesPaths, {
                bundler: getBundlerForTelemetry(bundler),
                durationInSeconds: compilerDuration,
                totalAppPagesCount,
              })
            )
          }
        }
        await runAfterProductionCompile({
          config,
          buildSpan: nextBuildSpan,
          telemetry,
          metadata: {
            projectDir: dir,
            distDir,
          },
        })
      }

      // #endregion

      // For app directory, we run type checking after build.
      if (appDir && !isCompileMode && !isGenerateMode) {
        await updateBuildDiagnostics({
          buildStage: 'type-checking',
        })
        await startTypeChecking(typeCheckingOptions)
        traceMemoryUsage('Finished type checking', nextBuildSpan)
      }

      // #region required-server-files
      const requiredServerFilesManifest = await nextBuildSpan
        .traceChild('generate-required-server-files')
        .traceAsyncFn(async () => {
          let runtimeConfig = getNextConfigRuntime(config)

          const normalizedCacheHandlers: Record<string, string> = {}
          for (const [key, value] of Object.entries(
            runtimeConfig.cacheHandlers || {}
          )) {
            if (key && value) {
              normalizedCacheHandlers[key] = path.relative(
                distDir,
                resolveCacheHandlerPathToFilesystem(value)
              )
            }
          }

          // getNextConfigRuntime only filters if experimental.runtimeServerDeploymentId is true,
          // but we unconditionally want to remove configFile for this manifest
          let runtimeConfigWithoutFilePath = { ...runtimeConfig }
          delete (runtimeConfigWithoutFilePath as NextConfigComplete).configFile

          const serverFilesManifest: RequiredServerFilesManifest = {
            version: 1,
            config: {
              ...runtimeConfigWithoutFilePath,
              distDir: buildDistDir,
              ...(ciEnvironment.hasNextSupport
                ? {
                    compress: false,
                  }
                : {}),
              cacheHandler: runtimeConfig.cacheHandler
                ? path.relative(
                    distDir,
                    resolveCacheHandlerPathToFilesystem(
                      runtimeConfig.cacheHandler
                    )
                  )
                : runtimeConfig.cacheHandler,
              cacheHandlers: normalizedCacheHandlers,
              experimental: {
                ...runtimeConfig.experimental,
                trustHostHeader: ciEnvironment.hasNextSupport,
                isExperimentalCompile: isCompileMode,
              },
            },
            appDir: dir,
            relativeAppDir: path.relative(outputFileTracingRoot, dir),
            files: [
              // distDir `{"type":"commonjs"}` boundary so `.next/server/**/*.js`
              // is loaded as CJS when the user's project is "type": "module".
              'package.json',
              ROUTES_MANIFEST,
              path.relative(distDir, pagesManifestPath),
              BUILD_MANIFEST,
              PRERENDER_MANIFEST,
              path.join(SERVER_DIRECTORY, PREVIEW_PROPS_MANIFEST),
              path.join(SERVER_DIRECTORY, FUNCTIONS_CONFIG_MANIFEST),
              path.join(SERVER_DIRECTORY, MIDDLEWARE_MANIFEST),
              path.join(SERVER_DIRECTORY, MIDDLEWARE_BUILD_MANIFEST + '.js'),
              ...(bundler !== Bundler.Turbopack
                ? [
                    path.join(
                      SERVER_DIRECTORY,
                      MIDDLEWARE_REACT_LOADABLE_MANIFEST + '.js'
                    ),
                    REACT_LOADABLE_MANIFEST,
                  ]
                : []),
              ...(appDir
                ? [
                    ...(config.experimental.sri
                      ? [
                          path.join(
                            SERVER_DIRECTORY,
                            SUBRESOURCE_INTEGRITY_MANIFEST + '.js'
                          ),
                          path.join(
                            SERVER_DIRECTORY,
                            SUBRESOURCE_INTEGRITY_MANIFEST + '.json'
                          ),
                        ]
                      : []),
                    path.join(SERVER_DIRECTORY, APP_PATHS_MANIFEST),
                    path.join(APP_PATH_ROUTES_MANIFEST),
                    path.join(
                      SERVER_DIRECTORY,
                      SERVER_REFERENCE_MANIFEST + '.js'
                    ),
                    path.join(
                      SERVER_DIRECTORY,
                      SERVER_REFERENCE_MANIFEST + '.json'
                    ),
                    path.join(SERVER_DIRECTORY, PREFETCH_HINTS),
                  ]
                : []),
              ...(pagesDir && bundler !== Bundler.Turbopack
                ? [
                    DYNAMIC_CSS_MANIFEST + '.json',
                    path.join(SERVER_DIRECTORY, DYNAMIC_CSS_MANIFEST + '.js'),
                  ]
                : []),
              BUILD_ID_FILE,
              path.join(SERVER_DIRECTORY, NEXT_FONT_MANIFEST + '.js'),
              path.join(SERVER_DIRECTORY, NEXT_FONT_MANIFEST + '.json'),
              SERVER_FILES_MANIFEST + '.json',
            ]
              .filter(nonNullable)
              .map((file) => path.join(buildDistDir, file)),
            ignore: [] as string[],
          }

          if (hasInstrumentationHook) {
            serverFilesManifest.files.push(
              path.join(
                buildDistDir,
                SERVER_DIRECTORY,
                `${INSTRUMENTATION_HOOK_FILENAME}.js`
              )
            )
            // If there are edge routes, append the edge instrumentation hook
            // Turbopack generates this chunk with a hashed name and references it in middleware-manifest.
            let edgeInstrumentationHook = path.join(
              buildDistDir,
              SERVER_DIRECTORY,
              `edge-${INSTRUMENTATION_HOOK_FILENAME}.js`
            )
            if (
              bundler !== Bundler.Turbopack &&
              existsSync(path.join(dir, edgeInstrumentationHook))
            ) {
              serverFilesManifest.files.push(edgeInstrumentationHook)
            }
          }

          if (config.experimental.optimizeCss) {
            const globOrig =
              require('next/dist/compiled/glob') as typeof import('next/dist/compiled/glob')

            const cssFilePaths = await new Promise<string[]>(
              (resolve, reject) => {
                globOrig(
                  '**/*.css',
                  { cwd: path.join(distDir, 'static') },
                  (err, files) => {
                    if (err) {
                      return reject(err)
                    }
                    resolve(files)
                  }
                )
              }
            )

            serverFilesManifest.files.push(
              ...cssFilePaths.map((filePath) =>
                path.join(buildDistDir, 'static', filePath)
              )
            )
          }

          // Under standalone mode, we need to ensure that the cache entry debug
          // handler is copied so that it can be used in the test. This is required
          // for the turbopack test to run as it's more strict about the build
          // directories. This is only used for testing and is not used in
          // production.
          if (
            process.env.__NEXT_TEST_MODE &&
            process.env.NEXT_PRIVATE_DEBUG_CACHE_ENTRY_HANDLERS
          ) {
            serverFilesManifest.files.push(
              path.relative(
                dir,
                path.isAbsolute(
                  process.env.NEXT_PRIVATE_DEBUG_CACHE_ENTRY_HANDLERS
                )
                  ? process.env.NEXT_PRIVATE_DEBUG_CACHE_ENTRY_HANDLERS
                  : path.join(
                      dir,
                      process.env.NEXT_PRIVATE_DEBUG_CACHE_ENTRY_HANDLERS
                    )
              )
            )
          }

          return serverFilesManifest
        })

      await writeRequiredServerFilesManifest(
        distDir,
        requiredServerFilesManifest
      )

      // #endregion
      // #region Collect data

      const totalPageCount = pageKeys.pages.length + (pageKeys.app?.length || 0)
      const numberOfWorkers = getNumberOfWorkers(config, totalPageCount)
      const collectingPageDataStart = process.hrtime()
      const postCompileSpinner = createSpinner(
        `Collecting page data using ${numberOfWorkers} worker${numberOfWorkers > 1 ? 's' : ''}`
      )

      const buildManifestPath = path.join(distDir, BUILD_MANIFEST)

      let staticAppPagesCount = 0
      let serverAppPagesCount = 0
      let edgeRuntimeAppCount = 0
      let edgeRuntimePagesCount = 0
      const ssgPages = new Set<string>()
      const ssgStaticFallbackPages = new Set<string>()
      const ssgBlockingFallbackPages = new Set<string>()
      const staticPages = new Set<string>()
      const invalidPages = new Set<string>()
      const serverPropsPages = new Set<string>()
      const additionalPaths = new Map<string, PrerenderedRoute[]>()
      const staticPaths = new Map<string, PrerenderedRoute[]>()
      const prerenderRouteMatchers = new Map<string, PrerenderRouteMatcher[]>()
      const paramMatchingByRoute = new Map<string, ParamMatching | undefined>()
      const appNormalizedPaths = new Map<string, string>()
      const fallbackModes = new Map<string, FallbackMode>()
      const appDefaultConfigs = new Map<string, AppSegmentConfig>()
      const pageInfos: PageInfos = new Map<string, PageInfo>()
      let pagesManifest = await readManifest<PagesManifest>(pagesManifestPath)
      // The pages that were compiled, i.e. that have a route module. With
      // i18n, exporting automatically static pages later replaces their entries
      // in `pagesManifest` with per-locale ones.
      const compiledPages = Object.keys(pagesManifest)
      const buildManifest = await readManifest<BuildManifest>(buildManifestPath)

      const appPathRoutes: Record<string, string> = {}
      const nativeAppPaths = new Set<string>()
      const nativeAppEntries = new Map<string, string>()

      if (appDir) {
        const appPathsManifest = await readManifest<Record<string, string>>(
          path.join(distDir, SERVER_DIRECTORY, APP_PATHS_MANIFEST)
        )

        // The app paths manifest contains only entries the compiler emitted.
        // Post-build consumers use this filtered list so they do not look for
        // output files belonging to candidates that were not emitted.
        const emittedAppPageKeySet = new Set(Object.keys(appPathsManifest))
        emittedAppPageKeys = discoveredAppPageKeys?.filter((appPageKey) =>
          emittedAppPageKeySet.has(appPageKey)
        )

        const appPathsByPathname = new Map<string, string[]>()
        for (const key in appPathsManifest) {
          if (
            config.experimental.goRoutes &&
            appPathsManifest[key].endsWith('.native.json')
          ) {
            nativeAppPaths.add(key)
            nativeAppEntries.set(key, appPathsManifest[key])
          }
          const pathname = normalizeAppPath(key)
          const routeAppPaths = appPathsByPathname.get(pathname)
          if (routeAppPaths) {
            routeAppPaths.push(key)
          } else {
            appPathsByPathname.set(pathname, [key])
          }
        }

        // Legacy deployment builders collapse this manifest by pathname using
        // the final entry. Keep that entry aligned with selectAppPageEntry so
        // the traced module and the module loaded at runtime cannot diverge.
        for (const [pathname, routeAppPaths] of appPathsByPathname) {
          for (const key of routeAppPaths.sort(compareAppPaths)) {
            appPathRoutes[key] = pathname
          }
        }

        if (config.experimental.strictRouteMatching && pageKeys.app) {
          const emittedAppPaths = new Set(
            emittedAppPageKeys?.map((appPageKey) =>
              normalizeAppPath(appPageKey)
            )
          )
          const retainedAppPaths = pageKeys.app.filter((appPath) =>
            emittedAppPaths.has(appPath)
          )
          pageKeys.app = retainedAppPaths.length ? retainedAppPaths : undefined
        }

        await writeManifest(
          path.join(distDir, APP_PATH_ROUTES_MANIFEST),
          appPathRoutes
        )
      }

      process.env.NEXT_PHASE = PHASE_PRODUCTION_BUILD

      staticWorker = createStaticWorker(config, {
        numberOfWorkers,
        // Port offset 0: export-page workers get the first debugger port after
        // the parent process (base + 1 + 0).
        debuggerPortOffset: 0,
        pendingShutdown: shutdownPromise,
        workerKillBudget,
        forkServer: staticWorkerForkServer,
      })

      const analysisBegin = process.hrtime()
      const staticCheckSpan = nextBuildSpan.traceChild('static-check')

      const functionsConfigManifest: FunctionsConfigManifest = {
        version: 1,
        functions: {},
      }

      const {
        customAppGetInitialProps,
        namedExports,
        isNextImageImported,
        hasNonStaticErrorPage,
      } = await staticCheckSpan.traceAsyncFn(async () => {
        if (isCompileMode) {
          return {
            customAppGetInitialProps: false,
            namedExports: [],
            isNextImageImported: true,
            hasNonStaticErrorPage: hasUserPagesRoutes,
          }
        }

        const { configFileName } = config
        const sriEnabled = Boolean(config.experimental.sri?.algorithm)

        const nonStaticErrorPageSpan = staticCheckSpan.traceChild(
          'check-static-error-page'
        )
        const errorPageHasCustomGetInitialProps =
          nonStaticErrorPageSpan.traceAsyncFn(
            async () =>
              hasCustomErrorPage &&
              (await staticWorker.hasCustomGetInitialProps({
                page: '/_error',
                distDir,
                checkingApp: false,
                sriEnabled,
              }))
          )

        const errorPageStaticResult = nonStaticErrorPageSpan.traceAsyncFn(
          async () =>
            hasCustomErrorPage &&
            staticWorker.isPageStatic({
              dir,
              page: '/_error',
              distDir,
              configFileName,
              cacheComponents: isAppCacheComponentsEnabled,
              partialPrefetching: config.partialPrefetching,
              authInterrupts: isAuthInterruptsEnabled,
              useCacheTimeout: config.experimental.useCacheTimeout,
              durableUseCacheEntries: Boolean(
                config.experimental.durableUseCacheEntries
              ),
              staticPageGenerationTimeout: config.staticPageGenerationTimeout,
              httpAgentOptions: config.httpAgentOptions,
              locales: config.i18n?.locales,
              defaultLocale: config.i18n?.defaultLocale,
              nextConfigOutput: config.output,
              cacheLifeProfiles: config.cacheLife,
              buildId,
              deploymentId: config.deploymentId,
              clientAssetToken: config.supportsImmutableAssets
                ? ''
                : config.deploymentId,
              sriEnabled,
              cacheMaxMemorySize: config.cacheMaxMemorySize,
            })
        )

        const appPageToCheck = '/_app'

        const customAppGetInitialPropsPromise = hasUserPagesRoutes
          ? staticWorker.hasCustomGetInitialProps({
              page: appPageToCheck,
              distDir,
              checkingApp: true,
              sriEnabled,
            })
          : Promise.resolve(false)

        const namedExportsPromise = hasUserPagesRoutes
          ? staticWorker.getDefinedNamedExports({
              page: appPageToCheck,
              distDir,
              sriEnabled,
            })
          : Promise.resolve([])

        // These checks are started early and only awaited after the per-page
        // checks below. If those throw first, the build shuts the static worker
        // down, which rejects any of these calls that are still queued. Mark
        // them as handled so that rejection can't surface as an
        // `unhandledRejection` and hide the error that actually failed the
        // build. Awaiting them later still observes the original outcome.
        for (const promise of [
          errorPageHasCustomGetInitialProps,
          errorPageStaticResult,
          customAppGetInitialPropsPromise,
          namedExportsPromise,
        ]) {
          promise.catch(() => {})
        }

        // eslint-disable-next-line @typescript-eslint/no-shadow
        let isNextImageImported: boolean | undefined

        const middlewareManifest: MiddlewareManifest = require(
          path.join(distDir, SERVER_DIRECTORY, MIDDLEWARE_MANIFEST)
        )

        const actionManifest = appDir
          ? (require(
              path.join(
                distDir,
                SERVER_DIRECTORY,
                SERVER_REFERENCE_MANIFEST + '.json'
              )
            ) as ActionManifest)
          : null
        const entriesWithAction = actionManifest ? new Set() : null
        if (actionManifest && entriesWithAction) {
          for (const id in actionManifest.node) {
            for (const entry in actionManifest.node[id].workers) {
              entriesWithAction.add(entry)
            }
          }
          for (const id in actionManifest.edge) {
            for (const entry in actionManifest.edge[id].workers) {
              entriesWithAction.add(entry)
            }
          }
        }

        for (const key of Object.keys(middlewareManifest?.functions)) {
          if (key.startsWith('/api')) {
            edgeRuntimePagesCount++
          }
        }

        // Reverse index of `appPathRoutes`: normalized pathname -> original app
        // paths that have an entry in `mappedAppPages`. Built once up front so
        // the per-page check below doesn't scan every route for every page.
        const originalAppPathsByPage = new Map<string, string[]>()
        if (mappedAppPages) {
          for (const originalPath in appPathRoutes) {
            if (!mappedAppPages[originalPath]) continue
            const normalizedPath = appPathRoutes[originalPath]
            const originalAppPaths = originalAppPathsByPage.get(normalizedPath)
            if (originalAppPaths) {
              originalAppPaths.push(originalPath)
            } else {
              originalAppPathsByPage.set(normalizedPath, [originalPath])
            }
          }
        }

        await Promise.all(
          Object.entries(pageKeys)
            .reduce<Array<{ pageType: keyof typeof pageKeys; page: string }>>(
              (acc, [key, files]) => {
                if (!files) {
                  return acc
                }

                const pageType = key as keyof typeof pageKeys

                for (const page of files) {
                  acc.push({ pageType, page })
                }

                return acc
              },
              []
            )
            .map(({ pageType, page }) => {
              const checkPageSpan = staticCheckSpan.traceChild('check-page', {
                page,
              })
              return checkPageSpan.traceAsyncFn(async () => {
                const actualPage = normalizePagePath(page)

                let isRoutePPREnabled = false
                let isEnsureStaticPage = false
                let isSSG = false
                let isStatic = false
                let ssgPageRoutes: string[] | null = null
                let pagePath = ''

                if (pageType === 'pages') {
                  pagePath =
                    pagesPaths.find((p) => {
                      p = normalizePathSep(p)
                      return (
                        p.startsWith(actualPage + '.') ||
                        p.startsWith(actualPage + '/index.')
                      )
                    }) || ''
                }
                let originalAppPath: string | undefined

                if (pageType === 'app' && mappedAppPages) {
                  const originalAppPaths = originalAppPathsByPage.get(page)

                  if (originalAppPaths) {
                    originalAppPath = selectAppPageEntry(page, originalAppPaths)
                    pagePath = mappedAppPages[originalAppPath].replace(
                      /^private-next-app-dir/,
                      ''
                    )
                  }
                }

                const pageFilePath = isAppBuiltinPage(pagePath)
                  ? pagePath
                  : path.join(
                      (pageType === 'pages' ? pagesDir : appDir) || '',
                      pagePath
                    )

                const isInsideAppDir = pageType === 'app'
                const staticInfo = pagePath
                  ? await getStaticInfoIncludingLayouts({
                      isInsideAppDir,
                      pageFilePath,
                      pageExtensions: config.pageExtensions,
                      appDir,
                      config,
                      isDev: false,
                      // If this route is an App Router page route, inherit the
                      // route segment configs (e.g. `runtime`) from the layout by
                      // passing the `originalAppPath`, which should end with `/page`.
                      page: isInsideAppDir ? originalAppPath! : page,
                    })
                  : undefined

                if (staticInfo?.hadUnsupportedValue) {
                  errorFromUnsupportedSegmentConfig()
                }

                // Go routes carry their static config in the native descriptor
                // Turbopack emitted, instead of in source-level static info.
                const nativeEntry = nativeAppEntries.get(
                  originalAppPath || page
                )
                const goConfig = nativeEntry
                  ? await readGoRouteConfig(
                      path.join(distDir, SERVER_DIRECTORY, nativeEntry),
                      pageFilePath
                    )
                  : undefined
                const maxDuration = goConfig
                  ? goConfig.maxDuration
                  : staticInfo?.maxDuration
                const preferredRegion = staticInfo?.preferredRegion

                // If there's any thing that would contribute to the functions
                // configuration, we need to add it to the manifest.
                if (
                  typeof staticInfo?.runtime !== 'undefined' ||
                  typeof maxDuration !== 'undefined' ||
                  typeof preferredRegion !== 'undefined'
                ) {
                  const regions = preferredRegion
                    ? typeof preferredRegion === 'string'
                      ? [preferredRegion]
                      : preferredRegion
                    : undefined

                  functionsConfigManifest.functions[page] = {
                    maxDuration,
                    ...(regions && { regions }),
                  }
                }

                const pageRuntime = middlewareManifest.functions[
                  originalAppPath || page
                ]
                  ? 'edge'
                  : staticInfo?.runtime

                if (
                  config.experimental.acceptMarkdown &&
                  pageType === 'app' &&
                  isEdgeRuntime(pageRuntime) &&
                  !isAppRouteRoute(originalAppPath || page)
                ) {
                  Log.warn(
                    `\`experimental.acceptMarkdown\` will not generate content for "${page}": the Edge runtime is not supported`
                  )
                }
                if (!isCompileMode) {
                  if (pageType === 'app' || !isReservedPage(page)) {
                    try {
                      let edgeInfo: any

                      if (isEdgeRuntime(pageRuntime)) {
                        if (pageType === 'app') {
                          edgeRuntimeAppCount++
                        } else {
                          edgeRuntimePagesCount++
                        }

                        const manifestKey =
                          pageType === 'pages' ? page : originalAppPath || ''

                        edgeInfo = middlewareManifest.functions[manifestKey]
                      }

                      let isPageStaticSpan =
                        checkPageSpan.traceChild('is-page-static')
                      let workerResult = await isPageStaticSpan.traceAsyncFn(
                        () => {
                          return staticWorker.isPageStatic({
                            dir,
                            page,
                            originalAppPath,
                            isNativeRoute: nativeAppPaths.has(
                              originalAppPath || page
                            ),
                            distDir,
                            configFileName,
                            httpAgentOptions: config.httpAgentOptions,
                            locales: config.i18n?.locales,
                            defaultLocale: config.i18n?.defaultLocale,
                            parentId: isPageStaticSpan.getId(),
                            pageRuntime,
                            edgeInfo,
                            pageType,
                            cacheComponents: isAppCacheComponentsEnabled,
                            partialPrefetching: config.partialPrefetching,
                            authInterrupts: isAuthInterruptsEnabled,
                            useCacheTimeout:
                              config.experimental.useCacheTimeout,
                            durableUseCacheEntries: Boolean(
                              config.experimental.durableUseCacheEntries
                            ),
                            staticPageGenerationTimeout:
                              config.staticPageGenerationTimeout,
                            cacheHandler: config.cacheHandler,
                            cacheHandlers: config.cacheHandlers,
                            isrFlushToDisk: ciEnvironment.hasNextSupport
                              ? false
                              : config.experimental.isrFlushToDisk,
                            cacheMaxMemorySize: config.cacheMaxMemorySize,
                            nextConfigOutput: config.output,
                            cacheLifeProfiles: config.cacheLife,
                            buildId,
                            deploymentId: config.deploymentId,
                            clientAssetToken: config.supportsImmutableAssets
                              ? ''
                              : config.deploymentId,
                            sriEnabled,
                            acceptMarkdown:
                              config.experimental.acceptMarkdown === true &&
                              config.output !== 'export' &&
                              !isAppCacheComponentsEnabled &&
                              !isEdgeRuntime(pageRuntime),
                          })
                        }
                      )

                      if (pageType === 'app' && originalAppPath) {
                        if (
                          isAppCacheComponentsEnabled &&
                          !isAppRouteRoute(originalAppPath)
                        ) {
                          // Include pages without exports: an omitted policy
                          // cannot silently inherit another route's closure.
                          paramMatchingByRoute.set(
                            originalAppPath,
                            workerResult.paramMatching
                          )
                        }
                        appNormalizedPaths.set(originalAppPath, page)
                        // TODO-APP: handle prerendering with edge
                        if (isEdgeRuntime(pageRuntime)) {
                          isStatic = false
                          isSSG = false

                          Log.warnOnce(
                            `Using edge runtime on a page currently disables static generation for that page`
                          )
                        } else {
                          const isDynamic = isDynamicRoute(page)

                          if (
                            typeof workerResult.isRoutePPREnabled === 'boolean'
                          ) {
                            isRoutePPREnabled = workerResult.isRoutePPREnabled
                            if (
                              config.cacheComponents &&
                              isRoutePPREnabled &&
                              workerResult.appConfig
                            ) {
                              isEnsureStaticPage =
                                workerResult.appConfig.ensureStatic ===
                                'navigation'
                            }
                          }

                          // If this route can be partially pre-rendered, then
                          // mark it as such and mark that it can be
                          // generated server-side.
                          if (workerResult.isRoutePPREnabled) {
                            isSSG = true
                            isStatic = true

                            staticPaths.set(originalAppPath, [])
                          }

                          if (workerResult.prerenderedRoutes) {
                            staticPaths.set(
                              originalAppPath,
                              workerResult.prerenderedRoutes
                            )
                            ssgPageRoutes = workerResult.prerenderedRoutes
                              .filter(
                                (route) => route.isPrerenderOutput !== false
                              )
                              .map((route) => route.pathname)
                            isSSG = true
                          }

                          if (workerResult.prerenderRouteMatchers) {
                            prerenderRouteMatchers.set(
                              originalAppPath,
                              workerResult.prerenderRouteMatchers
                            )
                          }

                          const appConfig = workerResult.appConfig || {}

                          // Markdown alternates require a fully static,
                          // non-revalidating page. Pages that are only found
                          // to be dynamic while prerendering fail in the
                          // export worker instead.
                          if (
                            workerResult.hasMarkdownExport &&
                            (appConfig.revalidate === 0 ||
                              typeof appConfig.revalidate === 'number')
                          ) {
                            throw new Error(
                              `\`experimental.acceptMarkdown\`: page "${normalizeAppPath(page)}" exports \`markdown\` but ${appConfig.revalidate === 0 ? 'is rendered dynamically' : `revalidates (revalidate: ${appConfig.revalidate})`}. Markdown alternates are only supported on fully static, non-revalidating pages.`
                            )
                          }

                          if (appConfig.revalidate !== 0) {
                            const hasGenerateStaticParams =
                              workerResult.prerenderedRoutes &&
                              workerResult.prerenderedRoutes.length > 0 &&
                              // in PPR, we create fallback routes with empty params.
                              // If at least one non-empty param exists, it must've been
                              // generated by `generateStaticParams`. Static metadata files
                              // use a placeholder path with empty params instead.
                              workerResult.prerenderedRoutes.some(
                                (route) =>
                                  isStaticMetadataFile(route.pathname) ||
                                  !isEmptyParams(route.params)
                              )
                            if (isDynamic && !hasGenerateStaticParams) {
                              if (workerResult.hasMarkdownExport) {
                                throw new Error(
                                  `\`experimental.acceptMarkdown\`: page "${normalizeAppPath(page)}" exports \`markdown\` but has no paths from \`generateStaticParams()\`. Markdown alternates are only generated for prerendered paths.`
                                )
                              }
                              if (config.output === 'export') {
                                throw new Error(
                                  `Page "${page}" is missing "generateStaticParams()" so it cannot be used with "output: export" config. See more info here: https://nextjs.org/docs/messages/generate-static-params`
                                )
                              }
                              if (isEnsureStaticPage) {
                                throwMissingGspErrorInStaticRoute(page)
                              }
                            }

                            // Mark the app as static if:
                            // - It has no dynamic param
                            // - It doesn't have generateStaticParams but `dynamic` is set to
                            //   `error` or `force-static`
                            if (!isDynamic) {
                              staticPaths.set(originalAppPath, [
                                {
                                  params: {},
                                  pathname: page,
                                  encodedPathname: page,
                                  fallbackRouteParams: [],
                                  fallbackMode:
                                    workerResult.prerenderFallbackMode,
                                  fallbackRootParams: [],
                                  throwOnEmptyStaticShell: true,
                                },
                              ])
                              isStatic = true
                            } else if (
                              !hasGenerateStaticParams &&
                              (appConfig.dynamic === 'error' ||
                                appConfig.dynamic === 'force-static')
                            ) {
                              staticPaths.set(originalAppPath, [])
                              isStatic = true
                              isRoutePPREnabled = false
                            }
                          }

                          if (workerResult.prerenderFallbackMode) {
                            fallbackModes.set(
                              originalAppPath,
                              workerResult.prerenderFallbackMode
                            )
                          }

                          appDefaultConfigs.set(originalAppPath, appConfig)
                        }
                      } else {
                        if (isEdgeRuntime(pageRuntime)) {
                          if (workerResult.hasStaticProps) {
                            console.warn(
                              `"getStaticProps" is not yet supported fully with "experimental-edge", detected on ${page}`
                            )
                          }
                          workerResult.isStatic = false
                          workerResult.hasStaticProps = false
                        }

                        if (workerResult.isNextImageImported) {
                          isNextImageImported = true
                        }

                        if (workerResult.hasStaticProps) {
                          ssgPages.add(page)
                          isSSG = true

                          if (
                            workerResult.prerenderedRoutes &&
                            workerResult.prerenderedRoutes.length > 0
                          ) {
                            additionalPaths.set(
                              page,
                              workerResult.prerenderedRoutes
                            )
                            ssgPageRoutes = workerResult.prerenderedRoutes.map(
                              (route) => route.pathname
                            )
                          }

                          if (
                            workerResult.prerenderFallbackMode ===
                            FallbackMode.BLOCKING_STATIC_RENDER
                          ) {
                            ssgBlockingFallbackPages.add(page)
                          } else if (
                            workerResult.prerenderFallbackMode ===
                            FallbackMode.PRERENDER
                          ) {
                            ssgStaticFallbackPages.add(page)
                          }
                        } else if (workerResult.hasServerProps) {
                          serverPropsPages.add(page)
                        } else if (
                          workerResult.isStatic &&
                          (await customAppGetInitialPropsPromise) === false
                        ) {
                          staticPages.add(page)
                          isStatic = true
                        }

                        if (hasPages404 && page === '/404') {
                          if (
                            !workerResult.isStatic &&
                            !workerResult.hasStaticProps
                          ) {
                            throw new Error(
                              `\`pages/404\` ${STATIC_STATUS_PAGE_GET_INITIAL_PROPS_ERROR}`
                            )
                          }
                          // we need to ensure the 404 lambda is present since we use
                          // it when _app has getInitialProps
                          if (
                            (await customAppGetInitialPropsPromise) &&
                            !workerResult.hasStaticProps
                          ) {
                            staticPages.delete(page)
                          }
                        }

                        if (
                          STATIC_STATUS_PAGES.includes(page) &&
                          !workerResult.isStatic &&
                          !workerResult.hasStaticProps
                        ) {
                          throw new Error(
                            `\`pages${page}\` ${STATIC_STATUS_PAGE_GET_INITIAL_PROPS_ERROR}`
                          )
                        }
                      }
                    } catch (err) {
                      if (
                        !isError(err) ||
                        err.message !== 'INVALID_DEFAULT_EXPORT'
                      )
                        throw err
                      invalidPages.add(page)
                    }
                  }

                  if (pageType === 'app') {
                    if (isSSG || isStatic) {
                      staticAppPagesCount++
                    } else {
                      serverAppPagesCount++
                    }
                  }
                }

                pageInfos.set(page, {
                  originalAppPath,
                  isStatic,
                  isSSG,
                  isRoutePPREnabled,
                  isEnsureStaticPage,
                  ssgPageRoutes,
                  initialCacheControl: undefined,
                  runtime: pageRuntime,
                  pageDuration: undefined,
                  ssgPageDurations: undefined,
                  hasEmptyStaticShell: undefined,
                })
              })
            })
        )

        if (isAppCacheComponentsEnabled) {
          validateParamMatchingCoherence(paramMatchingByRoute)
        }

        const errorPageResult = await errorPageStaticResult
        const nonStaticErrorPage =
          (await errorPageHasCustomGetInitialProps) ||
          (errorPageResult && errorPageResult.hasServerProps)

        const returnValue = {
          customAppGetInitialProps: await customAppGetInitialPropsPromise,
          namedExports: await namedExportsPromise,
          isNextImageImported,
          hasNonStaticErrorPage: nonStaticErrorPage,
        }

        return returnValue
      })

      finishSpinner(
        postCompileSpinner,
        `Collecting page data using ${numberOfWorkers} worker${numberOfWorkers > 1 ? 's' : ''} in ${hrtimeDurationToString(process.hrtime(collectingPageDataStart))}`
      )
      traceMemoryUsage('Finished collecting page data', nextBuildSpan)

      if (customAppGetInitialProps) {
        console.warn(
          bold(yellow(`Warning: `)) +
            yellow(
              `You have opted-out of Automatic Static Optimization due to \`getInitialProps\` in \`pages/_app\`. This does not opt-out pages with \`getStaticProps\``
            )
        )
        console.warn(
          'Read more: https://nextjs.org/docs/messages/opt-out-auto-static-optimization\n'
        )
      }

      const middlewareFile = normalizePathSep(
        proxyFilePath || middlewareFilePath || ''
      )

      if (middlewareFile) {
        // Is format of `(/src)/(proxy|middleware).<ext>`, so split by
        // "." and get the first part, regard rest of the extensions
        // to match the `page` value format.
        const page = middlewareFile.split('.')[0]

        const staticInfo = await getStaticInfoIncludingLayouts({
          isInsideAppDir: false,
          pageFilePath: path.join(dir, middlewareFile),
          config,
          appDir,
          pageExtensions: config.pageExtensions,
          isDev: false,
          page,
        })

        if (staticInfo.hadUnsupportedValue) {
          errorFromUnsupportedSegmentConfig()
        }

        if (staticInfo.runtime === 'nodejs' || isProxyFile(page)) {
          // Go proxies carry their static config in the native descriptor
          // Turbopack emitted, instead of in source-level static info.
          const goConfig = middlewareFile.endsWith('.go')
            ? await readGoProxyConfig(
                path.join(distDir, SERVER_DIRECTORY, 'middleware.native.json'),
                path.join(dir, middlewareFile),
                config
              )
            : undefined
          functionsConfigManifest.functions['/_middleware'] = {
            ...(goConfig
              ? {
                  runtime: 'go' as const,
                  nativeEntry: 'middleware.native.json',
                }
              : { runtime: 'nodejs' as const }),
            matchers: goConfig?.matchers ??
              staticInfo.middleware?.matchers ?? [
                {
                  regexp: '^.*$',
                  originalSource: '/:path*',
                },
              ],
          }

          if (bundler === Bundler.Turbopack) {
            const clientMiddlewareManifestJs = `self.__MIDDLEWARE_MATCHERS = ${JSON.stringify(
              functionsConfigManifest.functions['/_middleware'].matchers || [],
              null,
              2
            )};self.__MIDDLEWARE_MATCHERS_CB && self.__MIDDLEWARE_MATCHERS_CB()`

            let clientMiddlewareManifestPath = path.join(
              CLIENT_STATIC_FILES_PATH,
              buildId,
              TURBOPACK_CLIENT_MIDDLEWARE_MANIFEST
            )

            await writeFileUtf8(
              path.join(distDir, clientMiddlewareManifestPath),
              clientMiddlewareManifestJs
            )
          }
        }
      }

      await writeFunctionsConfigManifest(distDir, functionsConfigManifest)

      // #endregion
      // #region NFT

      if (
        bundler !== Bundler.Turbopack &&
        !isGenerateMode &&
        !buildTracesPromise
      ) {
        buildTracesPromise = nextBuildSpan
          .traceChild('collect-build-traces')
          .traceAsyncFn(() => {
            const { collectBuildTraces } =
              require('./collect-build-traces') as typeof import('./collect-build-traces')
            return collectBuildTraces({
              dir,
              config,
              distDir,
              edgeRuntimeRoutes: collectRoutesUsingEdgeRuntime(pageInfos),
              staticPages: [...staticPages],
              nextBuildSpan,
              buildTraceContext,
              outputFileTracingRoot,
            }).catch((err) => {
              console.error(err)
              throw err
            })
          })
      }

      if (serverPropsPages.size > 0 || ssgPages.size > 0) {
        // We update the routes manifest after the build with the
        // data routes since we can't determine these until after build
        routesManifest.dataRoutes = sortPages([
          ...serverPropsPages,
          ...ssgPages,
        ]).map((page) => {
          return buildDataRoute(page, buildId)
        })
      }

      // Service workers are compiled into `distDir/static/service-worker/` and register at a broader
      // scope than their own directory (e.g. `/`), so their script response needs a
      // `Service-Worker-Allowed` header.
      const serviceWorkerDir = path.join(distDir, 'static', 'service-worker')
      if (
        existsSync(serviceWorkerDir) &&
        (await fs.readdir(serviceWorkerDir)).length > 0
      ) {
        routesManifest.headers.push(
          buildCustomRoute('header', {
            source: `${config.basePath || ''}/_next/static/service-worker/:path*`,
            headers: [
              { key: 'Service-Worker-Allowed', value: config.basePath || '/' },
            ],
            locale: false,
            internal: true,
          })
        )
      }

      // We need to write the manifest with rewrites before build
      await nextBuildSpan
        .traceChild('write-routes-manifest')
        .traceAsyncFn(() => writeManifest(routesManifestPath, routesManifest))

      // Since custom _app.js can wrap the 404 page we have to opt-out of static optimization if it has getInitialProps
      // Only export the static 404 when there is no /_error present
      const useStaticPages404 =
        !customAppGetInitialProps && (!hasNonStaticErrorPage || hasPages404)

      if (invalidPages.size > 0) {
        const err = new Error(
          `Build optimization failed: found page${
            invalidPages.size === 1 ? '' : 's'
          } without a React Component as default export in \n${[...invalidPages]
            .map((pg) => `pages${pg}`)
            .join(
              '\n'
            )}\n\nSee https://nextjs.org/docs/messages/page-without-valid-component for more info.\n`
        ) as NextError
        err.code = 'BUILD_OPTIMIZATION_FAILED'
        throw err
      }

      await writeBuildId(distDir, buildId)

      const features: EventBuildFeatureUsage[] = [
        {
          featureName: 'experimental/cacheComponents',
          invocationCount: config.cacheComponents ? 1 : 0,
        },
        {
          featureName: 'experimental/goRoutes',
          invocationCount: config.experimental.goRoutes ? 1 : 0,
        },
        {
          featureName: 'experimental/optimizeCss',
          invocationCount: config.experimental.optimizeCss ? 1 : 0,
        },
        {
          featureName: 'experimental/nextScriptWorkers',
          invocationCount: config.experimental.nextScriptWorkers ? 1 : 0,
        },
        {
          featureName: 'turbopackFileSystemCache',
          invocationCount: config.experimental?.turbopackFileSystemCacheForBuild
            ? 1
            : 0,
        },
      ]
      telemetry.record(
        features.map((feature) => {
          return {
            eventName: EVENT_BUILD_FEATURE_USAGE,
            payload: feature,
          }
        })
      )

      // we don't need to inline for turbopack build as
      // it will handle it's own caching separate of compile
      if (isGenerateMode && bundler !== Bundler.Turbopack) {
        Log.info('Inlining static env ...')

        await nextBuildSpan
          .traceChild('inline-static-env')
          .traceAsyncFn(async () => {
            await inlineStaticEnv({
              distDir,
              config,
            })
          })
      }

      const middlewareManifest: MiddlewareManifest = await readManifest(
        path.join(distDir, SERVER_DIRECTORY, MIDDLEWARE_MANIFEST)
      )

      let notFoundRoutes: string[] = []
      let prerenderRoutes = new Map<
        string,
        {
          routes: { [route: string]: PrerenderManifestRoute }
          dynamicRoutes: { [route: string]: DynamicPrerenderManifestRoute }
        }
      >()
      // Keyed by the path (relative to `.next/server`) of the manifest that the
      // route loads at runtime, see `getPrerenderManifestRoutePath`.
      //
      // For app routes, `page` is the app page: several of them can serve the
      // same route (a page and its parallel slots), and they share a single
      // manifest, so that the data doesn't get split across variants that each
      // only see part of it. For pages routes, `page` must already be the
      // route's output path, i.e. have been through `normalizePagePath`, which
      // is not idempotent (`/` -> `/index` -> `/index/index`).
      function getPrerenderRoutesEntry(
        pageType: 'app' | 'pages',
        page: string
      ) {
        const manifestPath = getPrerenderManifestRoutePath(pageType, page)
        let entry = prerenderRoutes.get(manifestPath)
        if (!entry) {
          entry = { routes: {}, dynamicRoutes: {} }
          prerenderRoutes.set(manifestPath, entry)
        }
        return entry
      }

      // Accumulate per-route segment inlining decisions for
      // prefetch-hints.json. First-writer-wins: if multiple param
      // combinations exist for the same route pattern, use the first one.
      const prefetchHints: Record<string, PrefetchHints> = {}

      const tbdPrerenderRoutes: string[] = []

      const { i18n } = config

      const usedStaticStatusPages = STATIC_STATUS_PAGES.filter(
        (page) =>
          mappedPages[page] &&
          mappedPages[page].startsWith('private-next-pages')
      )
      // Compile mode leaves these pages as JavaScript. Only mark them static
      // when prerendering can produce the HTML consumed by the adapter.
      if (!isCompileMode) {
        for (const page of usedStaticStatusPages) {
          if (!ssgPages.has(page) && !customAppGetInitialProps) {
            staticPages.add(page)
          }
        }
      }

      const hasPages500 = !appDirOnly && usedStaticStatusPages.includes('/500')
      const useDefaultStatic500 =
        !hasPages500 && !hasNonStaticErrorPage && !customAppGetInitialProps

      const combinedPages = [...staticPages, ...ssgPages]
      const isAppGlobalErrorStatic = staticPaths.has(
        UNDERSCORE_GLOBAL_ERROR_ROUTE_ENTRY
      )
      const hasStaticAppGlobalError =
        hasAppGlobalError && isAppGlobalErrorStatic

      await updateBuildDiagnostics({
        buildStage: 'static-generation',
      })

      const hasGSPAndRevalidateZero = new Set<string>()

      // #endregion
      // #region SSG

      // we need to trigger automatic exporting when we have
      // - static 404/500
      // - getStaticProps paths
      // - experimental app is enabled
      if (
        !isCompileMode &&
        (combinedPages.length > 0 ||
          useStaticPages404 ||
          useDefaultStatic500 ||
          appDir)
      ) {
        const staticGenerationSpan =
          nextBuildSpan.traceChild('static-generation')
        await staticGenerationSpan.traceAsyncFn(async () => {
          detectConflictingPaths(
            [
              ...combinedPages,
              ...pageKeys.pages.filter((page) => !combinedPages.includes(page)),
            ],
            ssgPages,
            new Map(
              Array.from(additionalPaths.entries()).map(
                ([page, routes]): [string, string[]] => {
                  return [page, routes.map((route) => route.pathname)]
                }
              )
            )
          )

          const sortedStaticPaths = Array.from(staticPaths.entries()).sort(
            ([a], [b]) => a.localeCompare(b)
          )

          const exportApp = (require('../export') as typeof import('../export'))
            .default as typeof import('../export').default

          const exportConfig: NextConfigComplete = {
            ...config,
            // Default map will be the collection of automatic statically exported
            // pages and incremental pages.
            // n.b. we cannot handle this above in combinedPages because the dynamic
            // page must be in the `pages` array, but not in the mapping.
            exportPathMap: (defaultMap: ExportPathMap) => {
              // Dynamically routed pages should be prerendered to be used as
              // a client-side skeleton (fallback) while data is being fetched.
              // This ensures the end-user never sees a 500 or slow response from the
              // server.
              //
              // Note: prerendering disables automatic static optimization.
              ssgPages.forEach((page) => {
                if (isDynamicRoute(page)) {
                  tbdPrerenderRoutes.push(page)

                  if (ssgStaticFallbackPages.has(page)) {
                    // Override the rendering for the dynamic page to be treated as a
                    // fallback render.
                    if (i18n) {
                      defaultMap[`/${i18n.defaultLocale}${page}`] = {
                        page,
                        _pagesFallback: true,
                      }
                    } else {
                      defaultMap[page] = {
                        page,
                        _pagesFallback: true,
                      }
                    }
                  } else {
                    // Remove dynamically routed pages from the default path map when
                    // fallback behavior is disabled.
                    delete defaultMap[page]
                  }
                }
              })

              // Append the "well-known" routes we should prerender for, e.g. blog
              // post slugs.
              additionalPaths.forEach((routes, page) => {
                routes.forEach((route) => {
                  defaultMap[route.pathname] = {
                    page,
                    _ssgPath: route.encodedPathname,
                  }
                })
              })

              if (useStaticPages404 && !appDirOnly) {
                defaultMap['/404'] = {
                  page: hasPages404 ? '/404' : '/_error',
                }
              }

              if (useDefaultStatic500 && !appDirOnly) {
                defaultMap['/500'] = {
                  page: '/_error',
                }
              }

              // TODO: output manifest specific to app paths and their
              // revalidate periods and dynamicParams settings
              sortedStaticPaths.forEach(([originalAppPath, routes]) => {
                const appConfig = appDefaultConfigs.get(originalAppPath)
                const isDynamicError = appConfig?.dynamic === 'error'
                // Legacy dynamicParams=false closes the entire route tuple.
                // Explicit matching instead identifies the affected parameters.
                const paramMatching = paramMatchingByRoute.get(originalAppPath)
                let notFoundParams: readonly string[] | undefined
                if (paramMatching) {
                  notFoundParams = Object.keys(paramMatching).filter(
                    (name) => paramMatching[name] === 'not-found'
                  )
                } else if (
                  fallbackModes.get(originalAppPath) === FallbackMode.NOT_FOUND
                ) {
                  notFoundParams = Object.keys(
                    getRouteRegex(normalizeAppPath(originalAppPath)).groups
                  )
                }
                const isRoutePPREnabled: boolean = appConfig
                  ? isAppCacheComponentsEnabled
                  : false

                routes.forEach((route) => {
                  // If the route has any dynamic root segments, we need to skip
                  // rendering the route. This is because we don't support
                  // revalidating the shells without the parameters present.
                  // Note that we only have fallback root params if we also have
                  // PPR enabled for this route/app already.
                  if (
                    route.fallbackRootParams &&
                    route.fallbackRootParams.length > 0 &&
                    // We don't skip rendering the route if we have the
                    // following enabled. This is because the flight data now
                    // does not contain any of the route params and is instead
                    // completely static.
                    !config.cacheComponents
                  ) {
                    return
                  }

                  defaultMap[route.pathname] = {
                    page: originalAppPath,
                    _ssgPath: route.encodedPathname,
                    _fallbackRouteParams: route.fallbackRouteParams,
                    _notFoundParams: notFoundParams,
                    _isDynamicError: isDynamicError,
                    _isAppDir: true,
                    _isRoutePPREnabled: isRoutePPREnabled,
                    _allowEmptyStaticShell: !route.throwOnEmptyStaticShell,
                    // A fallback shell can only be upgraded if at least one of
                    // its fallback params is a `generateStaticParams` candidate,
                    // and only when Partial Prefetching is enabled. Otherwise
                    // nothing ever performs the upgrade, so flagging the shell
                    // would only cause the client to retry the prefetch.
                    _isFallbackUpgradeable:
                      Boolean(config.partialPrefetching) &&
                      (route.remainingPrerenderableParams?.length ?? 0) > 0,
                  }
                })
              })

              if (i18n) {
                for (const page of [
                  ...staticPages,
                  ...ssgPages,
                  ...(useStaticPages404 ? ['/404'] : []),
                  ...(useDefaultStatic500 ? ['/500'] : []),
                ]) {
                  const isSsg = ssgPages.has(page)
                  const isDynamic = isDynamicRoute(page)
                  const isFallback = isSsg && ssgStaticFallbackPages.has(page)

                  for (const locale of i18n.locales) {
                    // skip fallback generation for SSG pages without fallback mode
                    if (isSsg && isDynamic && !isFallback) continue
                    const outputPath = `/${locale}${page === '/' ? '' : page}`

                    defaultMap[outputPath] = {
                      page: defaultMap[page]?.page || page,
                      _locale: locale,
                      _pagesFallback: isFallback,
                    }
                  }

                  // remove non-locale prefixed variant from defaultMap
                  delete defaultMap[page]
                }
              }

              return defaultMap
            },
          }

          const outdir = path.join(distDir, 'export')
          const exportResult = await exportApp(
            dir,
            {
              nextConfig: exportConfig,
              enabledDirectories,
              silent: true,
              buildExport: true,
              debugOutput,
              debugPrerender,
              pages: combinedPages,
              outdir,
              statusMessage: `Generating static pages using ${numberOfWorkers} worker${numberOfWorkers > 1 ? 's' : ''}`,
              numWorkers: numberOfWorkers,
              appDirOnly,
              bundler,
            },
            nextBuildSpan,
            staticWorker
          )

          // If there was no result, there's nothing more to do.
          if (!exportResult) return

          const resolveFallbackMode = (
            matcher: PrerenderRouteMatcher,
            prerenderCandidate: PrerenderedRoute | undefined,
            hasEmptyStaticShell: boolean | undefined
          ) => {
            // An unconfigured parameter uses its shell to infer the miss mode.
            // This is separate from validation: even a required validation
            // render can be empty when the user opts out with instant=false.
            // Without matching configuration, preserve the existing heuristic
            // for optional, more generic shells.
            if (
              prerenderCandidate &&
              hasEmptyStaticShell &&
              (matcher.isFallbackModeInferred ||
                !prerenderCandidate.throwOnEmptyStaticShell) &&
              matcher.fallbackMode === FallbackMode.PRERENDER
            ) {
              return FallbackMode.BLOCKING_STATIC_RENDER
            }

            // If the route has no fallback mode, then we should use the
            // `NOT_FOUND` fallback mode.
            if (!matcher.fallbackMode) {
              return FallbackMode.NOT_FOUND
            }

            return matcher.fallbackMode
          }

          const getCacheControl = (
            exportPath: string,
            defaultRevalidate: Revalidate = false
          ): CacheControl => {
            const cacheControl =
              exportResult.byPath.get(exportPath)?.cacheControl

            if (!cacheControl) {
              return { revalidate: defaultRevalidate, expire: undefined }
            }

            if (
              cacheControl.revalidate !== false &&
              cacheControl.revalidate > 0 &&
              cacheControl.expire === undefined
            ) {
              return {
                revalidate: cacheControl.revalidate,
                expire: config.expireTime,
              }
            }

            return cacheControl
          }

          if (debugOutput || process.env.NEXT_SSG_FETCH_METRICS === '1') {
            recordFetchMetrics(exportResult)
          }

          writeTurborepoAccessTraceResult({
            distDir: buildDistDir,
            traces: [
              turborepoAccessTraceResult,
              ...exportResult.turborepoAccessTraceResults.values(),
            ],
          })

          notFoundRoutes = Array.from(exportResult.ssgNotFoundPaths)

          // remove server bundles that were exported
          for (const page of staticPages) {
            if (page === '/404') {
              // keep the pages 404 chunk as we might need it if we do want to runtime-render the
              // 404 in the function later
              continue
            }
            const serverBundle = getPagePath(page, distDir, undefined, false)
            await fs.unlink(serverBundle)
          }

          sortedStaticPaths.forEach(([originalAppPath, prerenderedRoutes]) => {
            const page = appNormalizedPaths.get(originalAppPath)
            if (!page) throw new InvariantError('Page not found')

            const appConfig = appDefaultConfigs.get(originalAppPath)
            if (!appConfig) throw new InvariantError('App config not found')

            const ssgPageRoutesSet = new Set(pageInfos.get(page)?.ssgPageRoutes)
            // Preserve the specificity order that unknown prerender routes had
            // before matchers were modeled separately. Some metadata, such as
            // prefetch hints, is collected using first-writer-wins semantics.
            const dynamicRouteMatchers = [
              ...sortPageObjects(
                prerenderRouteMatchers.get(originalAppPath) ?? [],
                (route) => route.pathname
              ),
            ]

            let hasRevalidateZero =
              appConfig.revalidate === 0 ||
              getCacheControl(page).revalidate === 0

            if (hasRevalidateZero && pageInfos.get(page)?.isStatic) {
              // if the page was marked as being static, but it contains dynamic data
              // (ie, in the case of a static generation bailout), then it should be marked dynamic
              pageInfos.set(page, {
                ...(pageInfos.get(page) as PageInfo),
                isStatic: false,
                isSSG: false,
              })
            }

            const isAppRouteHandler = isAppRouteRoute(originalAppPath)

            // When this is an app page and PPR is enabled, the route supports
            // partial pre-rendering.
            const isRoutePPREnabled: true | undefined =
              !isAppRouteHandler && isAppCacheComponentsEnabled
                ? true
                : undefined

            // htmlLimitedBots has been converted to a string during loadConfig.
            // The configured pattern replaces the default HTML-limited bot
            // pattern.
            const htmlLimitedBotsRegexString =
              config.htmlLimitedBots || HTML_LIMITED_BOT_UA_RE_STRING
            // Route `has` matchers anchor header values. Add surrounding
            // wildcards to preserve RegExp.test() substring semantics for
            // complete user-agent strings.
            const htmlLimitedBotsBypassRegexString = `.*(?:${htmlLimitedBotsRegexString}).*`

            // this flag is used to selectively bypass the static cache and invoke the lambda directly
            // to enable server actions on static routes
            const bypassFor: RouteHas[] = [
              { type: 'header', key: ACTION_HEADER },
              {
                type: 'header',
                key: 'content-type',
                value: 'multipart/form-data;.*',
              },
              // For PPR routes, bypass the shell for user agents configured
              // to receive blocking metadata and produce a dynamic render.
              ...(isRoutePPREnabled
                ? [
                    {
                      type: 'header' as const,
                      key: 'user-agent',
                      value: htmlLimitedBotsBypassRegexString,
                    },
                  ]
                : []),
            ]

            // Candidates without unknown params can become concrete static
            // outputs. Candidates with unknown params are finalized alongside
            // the logical matcher directives collected above.
            const concretePrerenderCandidates: PrerenderedRoute[] = []

            // Sort the outputted routes to ensure consistent output. Any route
            // though that has unknown route params will be pulled and sorted
            // independently. This is because the routes with unknown route
            // params will contain the dynamic path parameters, some of which
            // may conflict with the actual prerendered routes.
            const unsortedUnknownPrerenderRoutes: PrerenderedRoute[] = []
            const unsortedKnownPrerenderRoutes: PrerenderedRoute[] = []
            for (const prerenderedRoute of prerenderedRoutes) {
              let route = prerenderedRoute
              // Static metadata files under dynamic segments (e.g.
              // `/[id]/apple-icon.png`) produce the same bytes regardless of
              // params, so they prerender once to a canonical pathname with
              // dynamic segments replaced by `-` (e.g. `/-/apple-icon.png`).
              // Rewriting here ensures they land in `prerenderManifest.routes`
              // as known static entries rather than in `dynamicRoutes` with
              // fallback params, which they don't actually need.
              const staticMetadataPrerenderPathname =
                getStaticMetadataPrerenderPathname(prerenderedRoute.pathname)

              if (
                staticMetadataPrerenderPathname &&
                staticMetadataPrerenderPathname !== prerenderedRoute.pathname
              ) {
                route = {
                  params: prerenderedRoute.params,
                  pathname: staticMetadataPrerenderPathname,
                  encodedPathname: staticMetadataPrerenderPathname,
                  fallbackRouteParams: undefined,
                  fallbackMode: prerenderedRoute.fallbackMode,
                  fallbackRootParams: undefined,
                  throwOnEmptyStaticShell: undefined,
                }
              }

              if (
                route.fallbackRouteParams &&
                route.fallbackRouteParams.length > 0
              ) {
                unsortedUnknownPrerenderRoutes.push(route)
              } else {
                unsortedKnownPrerenderRoutes.push(route)
              }
            }

            const sortedUnknownPrerenderRoutes = sortPageObjects(
              unsortedUnknownPrerenderRoutes,
              (prerenderedRoute) => prerenderedRoute.pathname
            )
            const sortedKnownPrerenderRoutes = sortPageObjects(
              unsortedKnownPrerenderRoutes,
              (prerenderedRoute) => prerenderedRoute.pathname
            )

            prerenderedRoutes = [
              ...sortedKnownPrerenderRoutes,
              ...sortedUnknownPrerenderRoutes,
            ]

            for (const prerenderedRoute of prerenderedRoutes) {
              if (
                isRoutePPREnabled &&
                prerenderedRoute.fallbackRouteParams &&
                prerenderedRoute.fallbackRouteParams.length > 0
              ) {
                // Partial candidates have a corresponding matcher directive
                // and are finalized below after inspecting their render.
              } else {
                // If the route doesn't have unknown params, then we need to
                // add it to the list of static routes.
                concretePrerenderCandidates.push(prerenderedRoute)
              }
            }

            const isEnsureStaticPage =
              pageInfos.get(page)?.isEnsureStaticPage === true

            // Handle all the static routes.
            for (const route of concretePrerenderCandidates) {
              if (isDynamicRoute(page) && route.pathname === page) continue

              const pageInfo = pageInfos.get(page) as PageInfo
              const routeResult = exportResult.byPath.get(route.pathname)
              const {
                metadata = {},
                hasEmptyStaticShell,
                hasPostponed,
                hasStaticRsc,
              } = routeResult ?? {}

              const cacheControl = getCacheControl(
                route.pathname,
                appConfig.revalidate
              )

              // Generated concrete paths (for example `/blog/post-1`) inherit
              // the route-level classification from the dynamic page
              // (`/blog/[slug]`), but they also need their own export-time
              // metadata so the tree view can show whether that specific path
              // ended up fully static or partially prerendered.
              pageInfos.set(route.pathname, {
                ...pageInfo,
                ...(pageInfos.get(route.pathname) as PageInfo),
                ssgPageRoutes: null,
                ssgPageDurations: undefined,
                pageDuration: undefined,
                isDynamicAppRoute: false,
                hasPostponed,
                hasEmptyStaticShell,
                initialCacheControl: cacheControl,
              })

              // update the page (eg /blog/[slug]) to also have the postpone metadata
              pageInfos.set(page, {
                ...(pageInfos.get(page) as PageInfo),
                hasPostponed,
                hasEmptyStaticShell,
                initialCacheControl: cacheControl,
              })

              // Collect prefetch hints (first-writer-wins per page)
              if (metadata.prefetchHints && !(page in prefetchHints)) {
                prefetchHints[page] = metadata.prefetchHints
              }

              if (cacheControl.revalidate !== 0) {
                const normalizedRoute = normalizePagePath(route.pathname)

                let dataRoute: string | null
                if (isAppRouteHandler) {
                  dataRoute = null
                } else {
                  dataRoute = path.posix.join(`${normalizedRoute}${RSC_SUFFIX}`)
                }
                const prefetchDataRoute =
                  isRoutePPREnabled && dataRoute && hasStaticRsc
                    ? dataRoute
                    : undefined

                const meta = collectMeta(metadata)
                const status =
                  route.pathname === UNDERSCORE_NOT_FOUND_ROUTE
                    ? 404
                    : meta.status
                const isNotFoundTrue = notFoundRoutes.includes(route.pathname)
                let classification: PrerenderManifestClassification = {}
                if (!isNotFoundTrue) {
                  if (isAppRouteHandler) {
                    classification = {
                      routeType: 'route',
                      response: 'complete',
                      compute: 'static',
                    }
                  } else if (isRoutePPREnabled) {
                    classification = {
                      routeType: 'page',
                      ...getPprAppPageClassification(
                        route.pathname,
                        routeResult
                      ),
                    }
                  } else {
                    classification = getStaticAppPageClassification(
                      route.pathname,
                      routeResult
                    )
                  }
                }

                getPrerenderRoutesEntry('app', originalAppPath).routes[
                  route.pathname
                ] = {
                  initialStatus: status,
                  initialHeaders: meta.headers,
                  renderingMode: isAppPPREnabled
                    ? isRoutePPREnabled
                      ? RenderingMode.PARTIALLY_STATIC
                      : RenderingMode.STATIC
                    : undefined,
                  ...classification,
                  _isEnsureStaticPage: isEnsureStaticPage || undefined,
                  experimentalPPR: isRoutePPREnabled,
                  experimentalBypassFor: bypassFor,
                  initialRevalidateSeconds: cacheControl.revalidate,
                  initialExpireSeconds: cacheControl.expire,
                  srcRoute: page,
                  dataRoute,
                  prefetchDataRoute,
                  allowHeader: ALLOWED_HEADERS,
                }
              } else {
                hasRevalidateZero = true

                if (ssgPageRoutesSet.has(route.pathname)) {
                  const currentPageInfo = pageInfos.get(page) as PageInfo
                  // Remove the route from the SSG page routes if it bailed out
                  // during prerendering.
                  ssgPageRoutesSet.delete(route.pathname)

                  // Mark the route as having a GSP and revalidate zero.
                  if (ssgPageRoutesSet.size === 0) {
                    hasGSPAndRevalidateZero.delete(page)
                  } else {
                    hasGSPAndRevalidateZero.add(page)
                  }

                  pageInfos.set(page, {
                    ...currentPageInfo,
                    ssgPageRoutes: Array.from(ssgPageRoutesSet),
                    // If there are no SSG page routes left, then the page is not SSG.
                    isSSG:
                      ssgPageRoutesSet.size === 0
                        ? false
                        : currentPageInfo.isSSG,
                  })
                } else {
                  // we might have determined during prerendering that this page
                  // used dynamic data
                  pageInfos.set(route.pathname, {
                    ...(pageInfos.get(route.pathname) as PageInfo),
                    isSSG: false,
                    isStatic: false,
                  })
                }
              }
            }

            if (!hasRevalidateZero && isDynamicRoute(page)) {
              const paramMatching = paramMatchingByRoute.get(originalAppPath)
              const notFoundParams = paramMatching
                ? Object.keys(paramMatching).filter(
                    (name) => paramMatching[name] === 'not-found'
                  )
                : undefined
              // When PPR fallbacks aren't used, we need to include it here. If
              // they are enabled, then it'll already be included in the
              // prerendered routes.
              if (!isRoutePPREnabled) {
                dynamicRouteMatchers.push({
                  pathname: page,
                  fallbackRouteParams: [],
                  fallbackMode:
                    fallbackModes.get(originalAppPath) ??
                    FallbackMode.NOT_FOUND,
                  fallbackRootParams: [],
                })
              }

              // A logical matcher can have zero or more render candidates.
              // Today generateStaticParams produces at most one candidate per
              // pathname. Variants can multiply that into several artifacts
              // without changing the logical matcher, so retain every
              // candidate instead of letting pathname select whichever one was
              // inserted last.
              const prerenderCandidatesByPathname = new Map<
                string,
                PrerenderedRoute[]
              >()
              for (const candidate of prerenderedRoutes) {
                const candidates = prerenderCandidatesByPathname.get(
                  candidate.pathname
                )
                if (candidates) {
                  candidates.push(candidate)
                } else {
                  prerenderCandidatesByPathname.set(candidate.pathname, [
                    candidate,
                  ])
                }
              }

              const dynamicRouteEntries: Array<{
                matcher: PrerenderRouteMatcher
                prerenderCandidate: PrerenderedRoute | undefined
              }> = []
              for (const matcher of dynamicRouteMatchers) {
                const candidates = prerenderCandidatesByPathname.get(
                  matcher.pathname
                ) ?? [undefined]
                for (const prerenderCandidate of candidates) {
                  dynamicRouteEntries.push({
                    matcher,
                    prerenderCandidate,
                  })
                }
              }

              for (const {
                matcher: route,
                prerenderCandidate,
              } of dynamicRouteEntries) {
                // Static metadata files are rewritten above into the known
                // static bucket under their `-`-placeholder pathname, so any
                // entry that slips through here (e.g. an unexpected fallback
                // shape) must not generate a dynamic PRERENDER manifest entry
                // — the route handler shipped with the dynamic route still
                // serves these at runtime.
                if (isStaticMetadataFile(route.pathname)) {
                  continue
                }

                // This is the artifact associated with this matcher entry. It
                // currently has the same pathname as the logical matcher, but
                // that is not an invariant: variants can write several
                // artifacts for one matcher under distinct output paths.
                const prerenderOutputPathname =
                  prerenderCandidate?.pathname ?? route.pathname

                const normalizedRoute = normalizePagePath(
                  prerenderOutputPathname
                )
                const parentPageInfo = pageInfos.get(page) as PageInfo

                const routeResult = exportResult.byPath.get(
                  prerenderOutputPathname
                )
                const metadata = routeResult?.metadata

                const cacheControl = getCacheControl(prerenderOutputPathname)

                let dataRoute: string | null = null
                if (!isAppRouteHandler) {
                  dataRoute = path.posix.join(`${normalizedRoute}${RSC_SUFFIX}`)
                }

                let prefetchDataRoute: string | null = null
                let dynamicRoute = routesManifest.dynamicRoutes.find(
                  (r) => r.page === route.pathname
                )
                if (!isAppRouteHandler && isAppPPREnabled) {
                  // If the dynamic route wasn't found, then we need to create
                  // it. This ensures that for each fallback shell there's an
                  // entry in the app routes manifest which enables routing for
                  // this fallback shell.
                  if (!dynamicRoute) {
                    dynamicRoute = pageToRoute(route.pathname, page)
                    sourcePages.set(route.pathname, page)

                    // This route is not for the internal router, but instead
                    // for external routers.
                    dynamicRoute.skipInternalRouting = true

                    // Push this to the end of the array. The dynamic routes are
                    // sorted by page later.
                    dynamicRoutes.push(dynamicRoute)
                  }
                }

                if (
                  !isAppRouteHandler &&
                  (metadata?.segmentPaths ||
                    (route.fallbackRootParams &&
                      route.fallbackRootParams.length > 0))
                ) {
                  // If PPR isn't enabled, then we might not find the dynamic
                  // route by pathname. If that's the case, we need to find the
                  // route by page.
                  if (!dynamicRoute) {
                    dynamicRoute = dynamicRoutes.find((r) => r.page === page)

                    // If it can't be found by page, we must throw an error.
                    if (!dynamicRoute) {
                      throw new InvariantError('Dynamic route not found')
                    }
                  }

                  if (metadata?.segmentPaths) {
                    const pageSegmentPath = metadata.segmentPaths.find((item) =>
                      item.endsWith('__PAGE__')
                    )
                    if (!pageSegmentPath) {
                      throw new Error(`Invariant: missing __PAGE__ segmentPath`)
                    }

                    // We build a combined segment data route from the
                    // page segment as we need to limit the number of
                    // routes we output and they can be shared
                    const builtSegmentDataRoute = buildPrefetchSegmentDataRoute(
                      route.pathname,
                      pageSegmentPath
                    )

                    builtSegmentDataRoute.source =
                      builtSegmentDataRoute.source.replace(
                        '/__PAGE__\\.segment\\.rsc$',
                        `(?<segment>/__PAGE__\\.segment\\.rsc|\\.segment\\.rsc)(?:/)?$`
                      )
                    builtSegmentDataRoute.destination =
                      builtSegmentDataRoute.destination.replace(
                        '/__PAGE__.segment.rsc',
                        '$segment'
                      )
                    dynamicRoute.prefetchSegmentDataRoutes ??= []
                    dynamicRoute.prefetchSegmentDataRoutes.push(
                      builtSegmentDataRoute
                    )
                  }

                  // Collect prefetch hints (first-writer-wins per page)
                  if (metadata?.prefetchHints && !(page in prefetchHints)) {
                    prefetchHints[page] = metadata.prefetchHints
                  }
                }

                if (route.pathname === page) {
                  // The route pattern entry (for example `/blog/[slug]`) is
                  // also present in `dynamicRouteMatchers`. Keep updating the
                  // parent entry in place so it retains its `ssgPageRoutes`
                  // subtree; rewriting it like a concrete child route would
                  // lose the generated child paths from the build output.
                  pageInfos.set(page, {
                    ...(pageInfos.get(page) as PageInfo),
                    initialCacheControl: cacheControl,
                    isDynamicAppRoute: true,
                    // if PPR is turned on and the route contains a dynamic segment,
                    // we assume it'll be partially prerendered
                    hasPostponed: isRoutePPREnabled,
                  })
                } else {
                  // Concrete generated paths inherit the parent route's base
                  // metadata, but they should not themselves print a nested
                  // subtree. Clearing `ssgPageRoutes` here lets the tree view
                  // classify the child path with its own symbol only once.
                  pageInfos.set(route.pathname, {
                    ...parentPageInfo,
                    ...(pageInfos.get(route.pathname) as PageInfo),
                    ssgPageRoutes: null,
                    ssgPageDurations: undefined,
                    pageDuration: undefined,
                    initialCacheControl: cacheControl,
                    isDynamicAppRoute: true,
                    // if PPR is turned on and the route contains a dynamic segment,
                    // we assume it'll be partially prerendered
                    hasPostponed: isRoutePPREnabled,
                  })
                }

                const fallbackMode = resolveFallbackMode(
                  route,
                  prerenderCandidate,
                  routeResult?.hasEmptyStaticShell
                )

                // When the route is configured to serve a prerender, we should
                // use the cache control from the export result. If it can't be
                // found, mark that we should keep the shell forever
                // (revalidate: `false` via `getCacheControl()`).
                const fallbackCacheControl =
                  isRoutePPREnabled && fallbackMode === FallbackMode.PRERENDER
                    ? cacheControl
                    : undefined

                const fallback: Fallback = fallbackModeToFallbackField(
                  fallbackMode,
                  route.pathname
                )

                const meta =
                  metadata &&
                  isRoutePPREnabled &&
                  fallbackMode === FallbackMode.PRERENDER
                    ? collectMeta(metadata)
                    : {}
                const isExplicitlyBlocking =
                  fallbackMode === FallbackMode.BLOCKING_STATIC_RENDER &&
                  route.fallbackRouteParams.some(
                    ({ paramName }) =>
                      paramMatchingByRoute.get(originalAppPath)?.[paramName] ===
                      'blocking'
                  )
                let classification: PrerenderManifestClassification = {}
                if (!isAppRouteHandler) {
                  if (typeof fallback === 'string' && isRoutePPREnabled) {
                    classification = {
                      routeType:
                        (route.remainingPrerenderableParams?.length ?? 0) > 0
                          ? 'fallback'
                          : 'shell',
                      ...getPprAppPageClassification(
                        route.pathname,
                        routeResult
                      ),
                    }
                  } else if (fallback === null) {
                    classification = {
                      routeType: 'page',
                      response: 'empty',
                      // Static navigation guarantees static server output.
                      // Other PPR routes can render dynamically unless the
                      // parameter policy explicitly requires a prerender first.
                      compute: isEnsureStaticPage
                        ? 'static'
                        : isRoutePPREnabled && !isExplicitlyBlocking
                          ? 'dynamic'
                          : 'blocking',
                    }
                  }
                }

                getPrerenderRoutesEntry('app', originalAppPath).dynamicRoutes[
                  prerenderOutputPathname
                ] = {
                  notFoundParams,
                  experimentalPPR: isRoutePPREnabled,
                  remainingPrerenderableParams:
                    route.remainingPrerenderableParams,
                  _isEnsureStaticPage: isEnsureStaticPage || undefined,
                  // Only PPR routes use static-shell validation. Without a
                  // build-time prerender, false lets runtime rendering resolve
                  // the remaining prerenderable params during the static phase.
                  throwOnEmptyStaticShell: isRoutePPREnabled
                    ? prerenderCandidate
                      ? prerenderCandidate.throwOnEmptyStaticShell
                      : false
                    : undefined,
                  renderingMode: isAppPPREnabled
                    ? isRoutePPREnabled
                      ? RenderingMode.PARTIALLY_STATIC
                      : RenderingMode.STATIC
                    : undefined,
                  ...classification,
                  experimentalBypassFor: bypassFor,
                  routeRegex: normalizeRouteRegex(
                    getNamedRouteRegex(prerenderOutputPathname, {
                      prefixRouteKeys: false,
                    }).re.source
                  ),
                  dataRoute,
                  fallback,
                  isExplicitlyBlocking: isExplicitlyBlocking || undefined,
                  fallbackRevalidate: fallbackCacheControl?.revalidate,
                  fallbackExpire: fallbackCacheControl?.expire,
                  fallbackStatus: meta.status,
                  fallbackHeaders: meta.headers,
                  fallbackRootParams: route.fallbackRouteParams
                    ? route.fallbackRootParams
                    : undefined,
                  fallbackSourceRoute:
                    route.fallbackRouteParams &&
                    route.fallbackRouteParams.length > 0
                      ? page
                      : undefined,
                  fallbackRouteParams: route.fallbackRouteParams,
                  dataRouteRegex: !dataRoute
                    ? null
                    : normalizeRouteRegex(
                        getNamedRouteRegex(dataRoute, {
                          prefixRouteKeys: false,
                          includeSuffix: true,
                          excludeOptionalTrailingSlash: true,
                        }).re.source
                      ),
                  prefetchDataRoute,
                  prefetchDataRouteRegex: !prefetchDataRoute
                    ? undefined
                    : normalizeRouteRegex(
                        getNamedRouteRegex(prefetchDataRoute, {
                          prefixRouteKeys: false,
                          includeSuffix: true,
                          excludeOptionalTrailingSlash: true,
                        }).re.source
                      ),
                  allowHeader: ALLOWED_HEADERS,
                }
              }
            }
          })

          // Update pages manifest entries for exported pages.
          // The export worker writes pages directly to .next/server/pages/,
          // so no file moving is needed — only the manifest must be updated.
          const updatePagesManifestForExportedPage = (
            page: string,
            isSsg: boolean
          ) => {
            const isUnusedStaticStatusPage =
              STATIC_STATUS_PAGES.includes(page) &&
              !usedStaticStatusPages.includes(page)

            // SSG pages don't get manifest entries
            if (isSsg) return

            if (i18n) {
              // Replace non-locale entry with per-locale entries
              delete pagesManifest[page]
              for (const locale of i18n.locales) {
                const curPath = `/${locale}${page === '/' ? '' : page}`
                if (notFoundRoutes.includes(curPath)) continue
                const relativeDest =
                  page === '/'
                    ? `pages/${locale}.html`
                    : `pages${normalizePagePath(curPath)}.html`
                pagesManifest[curPath] = relativeDest
              }
            } else if (!isUnusedStaticStatusPage) {
              const file = normalizePagePath(page)
              pagesManifest[page] = `pages${file}.html`
            }
          }

          // Remove files for Pages Router paths that returned notFound during export.
          const deleteNotFoundPagesRouterFiles = (
            pathname: string,
            page: string
          ) => {
            const filename =
              config.adapterPath && config.output !== 'export'
                ? getRouteCacheKey(pathname, {
                    kind: RouteKind.PAGES,
                    sourceRoute: page,
                  })
                : `pages${normalizePagePath(pathname)}`
            return Promise.all(
              ['.html', '.json', '.meta'].map((extension) =>
                fs.rm(
                  path.join(
                    distDir,
                    SERVER_DIRECTORY,
                    `${filename}${extension}`
                  ),
                  { force: true }
                )
              )
            )
          }

          async function moveExportedAppNotFoundTo404() {
            return staticGenerationSpan
              .traceChild('move-exported-app-not-found-')
              .traceAsyncFn(async () => {
                const orig = path.join(
                  distDir,
                  'server',
                  config.adapterPath && config.output !== 'export'
                    ? `${getRouteCacheKey(UNDERSCORE_NOT_FOUND_ROUTE, {
                        kind: RouteKind.APP_PAGE,
                        sourceRoute: UNDERSCORE_NOT_FOUND_ROUTE_ENTRY,
                      })}.html`
                    : 'app/_not-found.html'
                )
                const updatedRelativeDest = path
                  .join('pages', '404.html')
                  .replace(/\\/g, '/')

                if (existsSync(orig)) {
                  // if 404.html folder doesn't exist, create it
                  await fs.mkdir(
                    path.dirname(
                      path.join(distDir, 'server', updatedRelativeDest)
                    ),
                    { recursive: true }
                  )
                  await fs.copyFile(
                    orig,
                    path.join(distDir, 'server', updatedRelativeDest)
                  )

                  // since the app router not found is prioritized over pages router,
                  // we have to ensure the app router entries are available for all locales
                  if (i18n) {
                    for (const locale of i18n.locales) {
                      const curPath = `/${locale}/404`
                      pagesManifest[curPath] = updatedRelativeDest
                    }
                  }

                  pagesManifest['/404'] = updatedRelativeDest
                }
              })
          }

          async function moveExportedAppGlobalErrorTo500() {
            return staticGenerationSpan
              .traceChild('move-exported-app-global-error-')
              .traceAsyncFn(async () => {
                // If static 500.html exists in pages router, don't move it
                if (
                  existsSync(path.join(distDir, 'server', 'pages', '500.html'))
                ) {
                  return
                }

                // Only handle 500.html generation for static export
                const orig = path.join(
                  distDir,
                  'server',
                  config.adapterPath && config.output !== 'export'
                    ? `${getRouteCacheKey(UNDERSCORE_GLOBAL_ERROR_ROUTE, {
                        kind: RouteKind.APP_PAGE,
                        sourceRoute: UNDERSCORE_GLOBAL_ERROR_ROUTE_ENTRY,
                      })}.html`
                    : 'app/_global-error.html'
                )
                if (existsSync(orig)) {
                  const error500Html = path.join(
                    distDir,
                    'server',
                    'pages',
                    '500.html'
                  )

                  // if 500.html folder doesn't exist, create it
                  await fs.mkdir(path.dirname(error500Html), {
                    recursive: true,
                  })
                  await fs.copyFile(orig, error500Html)

                  pagesManifest['/500'] = path
                    .join('pages', '500.html')
                    .replace(/\\/g, '/')
                }
              })
          }

          // If there's a fully static /not-found inside app, we prefer it over
          // the pages 404. A partially prerendered not-found is only a shell,
          // so it must remain associated with its resumable prerender output.
          const hasStaticApp404 =
            hasApp404 &&
            staticPaths.has(UNDERSCORE_NOT_FOUND_ROUTE_ENTRY) &&
            !pageInfos.get(UNDERSCORE_NOT_FOUND_ROUTE)?.hasPostponed

          if (hasStaticApp404) {
            await moveExportedAppNotFoundTo404()
          } else {
            // Update manifest for default 404 page
            if (
              !hasPages404 &&
              !hasApp404 &&
              useStaticPages404 &&
              !appDirOnly
            ) {
              updatePagesManifestForExportedPage('/404', false)
            }
          }

          if (useDefaultStatic500 && !appDirOnly) {
            updatePagesManifestForExportedPage('/500', false)
          }

          // If there's app router and no pages router, use app router built-in 500.html
          if (
            hasStaticAppGlobalError &&
            mappedAppPages &&
            Object.keys(mappedAppPages).length > 0
          ) {
            await moveExportedAppGlobalErrorTo500()
          }

          for (const page of combinedPages) {
            const isSsg = ssgPages.has(page)
            const isStaticSsgFallback = ssgStaticFallbackPages.has(page)
            const isDynamic = isDynamicRoute(page)
            const file = normalizePagePath(page)

            const pageInfo = pageInfos.get(page)
            const durationInfo = exportResult.byPage.get(page)
            if (pageInfo && durationInfo) {
              // Set Build Duration
              if (pageInfo.ssgPageRoutes) {
                pageInfo.ssgPageDurations = pageInfo.ssgPageRoutes.map(
                  (pagePath) => {
                    const duration = durationInfo.durationsByPath.get(pagePath)
                    if (typeof duration === 'undefined') {
                      throw new Error("Invariant: page wasn't built")
                    }

                    return duration
                  }
                )
              }
              pageInfo.pageDuration = durationInfo.durationsByPath.get(page)
            }

            // The dynamic version of SSG pages are only prerendered if the
            // fallback is enabled. Below, we handle the specific prerenders
            // of these.
            const hasHtmlOutput = !(isSsg && isDynamic && !isStaticSsgFallback)

            if (hasHtmlOutput) {
              updatePagesManifestForExportedPage(page, isSsg)
            }

            if (isSsg) {
              if (!isDynamic) {
                if (i18n) {
                  // TODO: do we want to show all locale variants in build output
                  for (const locale of i18n.locales) {
                    const localePage = `/${locale}${page === '/' ? '' : page}`
                    const isNotFoundTrue = notFoundRoutes.includes(localePage)

                    if (isNotFoundTrue) {
                      await deleteNotFoundPagesRouterFiles(localePage, page)
                    }

                    const cacheControl = getCacheControl(localePage)

                    getPrerenderRoutesEntry('pages', file).routes[localePage] =
                      {
                        ...(!isNotFoundTrue && {
                          routeType: 'page' as const,
                          response: 'complete' as const,
                          compute: 'static' as const,
                        }),
                        initialRevalidateSeconds: cacheControl.revalidate,
                        initialExpireSeconds: cacheControl.expire,
                        experimentalPPR: undefined,
                        renderingMode: undefined,
                        srcRoute: null,
                        dataRoute: path.posix.join(
                          '/_next/data',
                          buildId,
                          `${localePage}.json`
                        ),
                        prefetchDataRoute: undefined,
                        allowHeader: ALLOWED_HEADERS,
                      }
                  }
                } else {
                  const isNotFoundTrue = notFoundRoutes.includes(page)
                  if (isNotFoundTrue) {
                    await deleteNotFoundPagesRouterFiles(page, page)
                  }

                  const cacheControl = getCacheControl(page)

                  getPrerenderRoutesEntry('pages', file).routes[page] = {
                    ...(!isNotFoundTrue && {
                      routeType: 'page' as const,
                      response: 'complete' as const,
                      compute: 'static' as const,
                    }),
                    initialRevalidateSeconds: cacheControl.revalidate,
                    initialExpireSeconds: cacheControl.expire,
                    experimentalPPR: undefined,
                    renderingMode: undefined,
                    srcRoute: null,
                    dataRoute: path.posix.join(
                      '/_next/data',
                      buildId,
                      `${file}.json`
                    ),
                    // Pages does not have a prefetch data route.
                    prefetchDataRoute: undefined,
                    allowHeader: ALLOWED_HEADERS,
                  }
                }
                if (pageInfo) {
                  pageInfo.initialCacheControl = getCacheControl(page)
                }
              } else {
                // For a dynamic SSG page, the export worker already wrote
                // the HTML/JSON files directly to their final location.
                // We only need to update the prerender manifest.
                for (const route of additionalPaths.get(page) ?? []) {
                  const isNotFoundTrue = notFoundRoutes.includes(route.pathname)
                  if (isNotFoundTrue) {
                    await deleteNotFoundPagesRouterFiles(route.pathname, page)
                  }

                  const cacheControl = getCacheControl(route.pathname)

                  getPrerenderRoutesEntry('pages', file).routes[
                    route.pathname
                  ] = {
                    ...(!isNotFoundTrue && {
                      routeType: 'page' as const,
                      response: 'complete' as const,
                      compute: 'static' as const,
                    }),
                    initialRevalidateSeconds: cacheControl.revalidate,
                    initialExpireSeconds: cacheControl.expire,
                    experimentalPPR: undefined,
                    renderingMode: undefined,
                    srcRoute: page,
                    dataRoute: path.posix.join(
                      '/_next/data',
                      buildId,
                      `${normalizePagePath(route.pathname)}.json`
                    ),
                    // Pages does not have a prefetch data route.
                    prefetchDataRoute: undefined,
                    allowHeader: ALLOWED_HEADERS,
                  }

                  if (pageInfo) {
                    pageInfo.initialCacheControl = cacheControl
                  }
                }
              }
            }
          }

          await writeManifest(pagesManifestPath, pagesManifest)
        })

        // As we may have modified the dynamicRoutes, we need to sort the
        // dynamic routes by page.
        routesManifest.dynamicRoutes = sortSortableRouteObjects(
          dynamicRoutes,
          (route) => ({
            // If the route is PPR enabled, and has an associated source page,
            // use it. Otherwise fallback to the page which should be the same.
            sourcePage: sourcePages.get(route.page) ?? route.page,
            page: route.page,
          })
        )

        // `experimental.acceptMarkdown`: route `Accept: text/markdown`
        // requests to the alternates written while prerendering, after the
        // user's own `beforeFiles` rewrites.
        if (
          config.experimental.acceptMarkdown &&
          config.output !== 'export' &&
          !isAppCacheComponentsEnabled
        ) {
          // The prerendered paths, i.e. the keys of the prerender manifest's
          // `routes`, which is only assembled after this manifest is written.
          const prerenderedPaths = [...prerenderRoutes.values()].flatMap(
            (entry) => Object.keys(entry.routes)
          )
          const {
            rewrites: markdownRewrites,
            alternates,
            warnings,
          } = generateMarkdownRewrites({
            prerenderedPaths,
            encodedPathnames: new Map(
              [...staticPaths.values(), ...additionalPaths.values()]
                .flat()
                .map((route) => [route.pathname, route.encodedPathname])
            ),
            distDir,
            publicDir: hasPublicDir ? publicDir : undefined,
            routePathnames: new Set([
              ...(pageKeys.app ?? []).map((p) => normalizeAppPath(p)),
              ...pageKeys.pages,
              // Concrete prerendered paths, e.g. a generated `/files/a.md`.
              ...prerenderedPaths,
            ]),
            basePath: config.basePath,
            trailingSlash: Boolean(config.trailingSlash),
          })
          for (const warning of warnings) Log.warn(warning)
          routesManifest.rewrites.beforeFiles.push(
            ...markdownRewrites.map((r) => buildCustomRoute('rewrite', r))
          )
          routesManifest.markdownAlternates = alternates
        }

        // Now write the routes manifest out.
        await nextBuildSpan
          .traceChild('write-routes-manifest')
          .traceAsyncFn(() => writeManifest(routesManifestPath, routesManifest))
      }

      flushTurbopackWarnings()

      const finalizingPageOptimizationStart = process.hrtime()
      const postBuildSpinner = createSpinner('Finalizing page optimization')
      let buildTracesSpinner
      let buildTracesStart
      if (buildTracesPromise) {
        buildTracesStart = process.hrtime()
        buildTracesSpinner = createSpinner('Collecting build traces')
      }

      // When output: export we want to end the worker later as it's still used for writeFullyStaticExport
      if (config.output !== 'export') {
        // ensure the worker is not left hanging
        await staticWorker?.shutdown()
        staticWorker = undefined! // Reset staticWorker to make sure it does not end in `finally`
      }

      const analysisEnd = process.hrtime(analysisBegin)
      telemetry.record(
        eventBuildOptimize(pagesPaths, {
          durationInSeconds: analysisEnd[0],
          staticPageCount: staticPages.size,
          staticPropsPageCount: ssgPages.size,
          serverPropsPageCount: serverPropsPages.size,
          ssrPageCount:
            pagesPaths.length -
            (staticPages.size + ssgPages.size + serverPropsPages.size),
          hasStatic404: useStaticPages404,
          hasReportWebVitals:
            namedExports?.includes('reportWebVitals') ?? false,
          rewritesCount: combinedRewrites.length,
          headersCount: headers.length,
          redirectsCount: redirects.length - 1, // reduce one for trailing slash
          headersWithHasCount: headers.filter((r: any) => !!r.has).length,
          rewritesWithHasCount: combinedRewrites.filter((r: any) => !!r.has)
            .length,
          redirectsWithHasCount: redirects.filter((r: any) => !!r.has).length,
          middlewareCount: hasMiddlewareFile || hasProxyFile ? 1 : 0,
          totalAppPagesCount,
          staticAppPagesCount,
          serverAppPagesCount,
          edgeRuntimeAppCount,
          edgeRuntimePagesCount,
        })
      )

      if (NextBuildContext.telemetryState) {
        const events = eventBuildFeatureUsage(
          NextBuildContext.telemetryState.usages
        )
        telemetry.record(events)
        telemetry.record(
          eventPackageUsedInGetServerSideProps(
            NextBuildContext.telemetryState.packagesUsedInServerSideProps
          )
        )
        const useCacheTracker = NextBuildContext.telemetryState.useCacheTracker

        for (const [key, value] of Object.entries(useCacheTracker)) {
          telemetry.record(
            eventBuildFeatureUsage([
              {
                featureName: key as UseCacheTrackerKey,
                invocationCount: value,
              },
            ])
          )
        }
      }

      if (ssgPages.size > 0 || appDir) {
        tbdPrerenderRoutes.forEach((tbdRoute) => {
          const normalizedRoute = normalizePagePath(tbdRoute)
          const dataRoute = path.posix.join(
            '/_next/data',
            buildId,
            `${normalizedRoute}.json`
          )
          let fallback: Fallback = false
          if (ssgBlockingFallbackPages.has(tbdRoute)) {
            fallback = null
          } else if (ssgStaticFallbackPages.has(tbdRoute)) {
            fallback = `${normalizedRoute}.html`
          }

          getPrerenderRoutesEntry('pages', normalizedRoute).dynamicRoutes[
            tbdRoute
          ] = {
            routeRegex: normalizeRouteRegex(
              getNamedRouteRegex(tbdRoute, {
                prefixRouteKeys: false,
              }).re.source
            ),
            experimentalPPR: undefined,
            renderingMode: undefined,
            dataRoute,
            fallback,
            ...getPagesFallbackClassification(fallback),
            fallbackRevalidate: undefined,
            fallbackExpire: undefined,
            fallbackSourceRoute: undefined,
            fallbackRootParams: undefined,
            fallbackRouteParams: undefined,
            dataRouteRegex: normalizeRouteRegex(
              getNamedRouteRegex(dataRoute, {
                prefixRouteKeys: true,
                includeSuffix: true,
                excludeOptionalTrailingSlash: true,
              }).re.source
            ),
            // Pages does not have a prefetch data route.
            prefetchDataRoute: undefined,
            prefetchDataRouteRegex: undefined,
            allowHeader: ALLOWED_HEADERS,
          }
        })
      }

      // Defensive sweep: static metadata files should never end up in
      // `dynamicRoutes` because they are rewritten to the `-`-placeholder
      // pathname and added to `routes` above. If anything upstream
      // (e.g. a code path that calls `addDynamicRoute` directly) still
      // registers a bracketed entry like `/[id]/apple-icon.png` here, the
      // adapter would later look for a parent app output that doesn't
      // exist and throw an invariant error. Strip those entries before the
      // manifests are written.
      for (const entry of prerenderRoutes.values()) {
        for (const route of Object.keys(entry.dynamicRoutes)) {
          if (isStaticMetadataFile(route)) {
            delete entry.dynamicRoutes[route]
          }
        }
      }

      // The "legacy" prerender manifest for builder/adapter
      const prerenderManifest: PrerenderManifest = {
        version: 4,
        // Record evaluated exports, including empty fragments, rather than
        // inferring API usage from the resulting fallback modes.
        __private_unstable_hasParamMatching:
          [...paramMatchingByRoute.values()].some(
            (paramMatching) => paramMatching !== undefined
          ) || undefined,
        routes: Object.fromEntries(
          [...prerenderRoutes.values()].flatMap((route) =>
            Object.entries(route.routes)
          )
        ),
        dynamicRoutes: Object.fromEntries(
          [...prerenderRoutes.values()].flatMap((route) =>
            Object.entries(route.dynamicRoutes)
          )
        ),
        notFoundRoutes,
        preview: previewProps,
      }

      if (ssgPages.size > 0 || appDir) {
        NextBuildContext.previewModeId = previewProps.previewModeId
        NextBuildContext.fetchCacheKeyPrefix =
          config.experimental.fetchCacheKeyPrefix
        NextBuildContext.allowedRevalidateHeaderKeys =
          config.experimental.allowedRevalidateHeaderKeys

        await writePrerenderManifest(
          path.join(distDir, PRERENDER_MANIFEST),
          prerenderManifest
        )
        await writeManifest(
          path.join(distDir, SERVER_DIRECTORY, PREFETCH_HINTS),
          prefetchHints
        )
        await writeClientSsgManifest(prerenderManifest, {
          distDir,
          buildId,
          locales: config.i18n?.locales,
        })
      } else {
        await writePrerenderManifest(path.join(distDir, PRERENDER_MANIFEST), {
          version: 4,
          routes: {},
          dynamicRoutes: {},
          notFoundRoutes: [],
          preview: previewProps,
        })
      }

      // Every route loads its own prerender manifest at runtime, so make sure one
      // exists for each of them. Routes that didn't record any prerender data get
      // an empty manifest rather than no file at all.
      for (const page of compiledPages) {
        // `/_app` and `/_document` are not route modules and never load one.
        if (page === '/_app' || page === '/_document') continue
        getPrerenderRoutesEntry('pages', normalizePagePath(page))
      }
      for (const originalAppPath of Object.keys(appPathRoutes)) {
        getPrerenderRoutesEntry('app', originalAppPath)
      }

      // The adapter and its capabilities are resolved once and also passed to
      // handleBuildComplete.
      const adapter = config.adapterPath
        ? await loadAdapter(config.adapterPath)
        : undefined
      const adapterCapabilities = adapter?.getCapabilities?.({ config })

      // Write the per-route prerender manifests which are used by the Next.js runtime.
      // With the `minimalModeOnly` adapter capability, the build is only served
      // in minimal mode, which never reads the 'default' fields.
      const minimalModeOnly = adapterCapabilities?.minimalModeOnly === true
      const routeRuntimeKeys = getRuntimeKeys(
        PRERENDER_MANIFEST_ROUTE_RUNTIME_KEYS,
        minimalModeOnly
      )
      const dynamicRouteRuntimeKeys = getRuntimeKeys(
        DYNAMIC_PRERENDER_MANIFEST_ROUTE_RUNTIME_KEYS,
        minimalModeOnly
      )
      for (const [manifestPath, manifest] of prerenderRoutes) {
        const file = path.join(distDir, SERVER_DIRECTORY, manifestPath)
        await mkdir(path.dirname(file), { recursive: true })
        await writePrerenderManifest(file, {
          version: 4,
          routes: Object.fromEntries(
            Object.entries(manifest.routes).map(([route, value]) => [
              route,
              pickKeys(value, routeRuntimeKeys),
            ])
          ),
          dynamicRoutes: Object.fromEntries(
            Object.entries(manifest.dynamicRoutes).map(([route, value]) => [
              route,
              pickKeys(value, dynamicRouteRuntimeKeys),
            ])
          ),
          // Populate with the global list of not-found routes.
          notFoundRoutes,
        } satisfies PrerenderManifestRuntime)
      }

      await writeManifest(
        path.join(distDir, 'server', PREVIEW_PROPS_MANIFEST),
        previewProps
      )

      // #endregion

      await writeImagesManifest(distDir, config)
      await writeManifest(path.join(distDir, EXPORT_MARKER), {
        version: 1,
        hasExportPathMap: typeof config.exportPathMap === 'function',
        exportTrailingSlash: config.trailingSlash === true,
        isNextImageImported: isNextImageImported === true,
      })
      await fs.unlink(path.join(distDir, EXPORT_DETAIL)).catch((err) => {
        if (err.code === 'ENOENT') {
          return Promise.resolve()
        }
        return Promise.reject(err)
      })

      if (Boolean(config.experimental.nextScriptWorkers)) {
        await nextBuildSpan
          .traceChild('verify-partytown-setup')
          .traceAsyncFn(async () => {
            await verifyPartytownSetup(
              dir,
              path.join(distDir, CLIENT_STATIC_FILES_PATH)
            )
          })
      }

      await buildTracesPromise

      if (buildTracesStart) {
        finishSpinner(
          buildTracesSpinner,
          `Collecting build traces in ${hrtimeDurationToString(process.hrtime(buildTracesStart))}`
        )
        buildTracesSpinner = undefined
      }

      if (proxyFilePath && bundler !== Bundler.Turbopack) {
        await fs.rename(
          path.join(distDir, SERVER_DIRECTORY, 'proxy.js'),
          path.join(distDir, SERVER_DIRECTORY, 'middleware.js')
        )
        await fs.rename(
          path.join(distDir, SERVER_DIRECTORY, 'proxy.js.nft.json'),
          path.join(distDir, SERVER_DIRECTORY, 'middleware.js.nft.json')
        )

        const middlewareNft = JSON.parse(
          await fs.readFile(
            path.join(distDir, SERVER_DIRECTORY, 'middleware.js.nft.json'),
            'utf8'
          )
        )

        // When Proxy self-reference itself e.g. __filename, it is traced to
        // the NFT file. However, since we rename 'proxy.js' to 'middleware.js',
        // the files in NFT will differ from the actual outputs, which will fail
        // for the providers like Vercel that uses NFT. Therefore also rename
        // the 'proxy.js' to 'middleware.js' in the NFT file.
        let hasProxyJsInNft = false
        middlewareNft.files = middlewareNft.files.map((file: string) => {
          if (file === 'proxy.js') {
            hasProxyJsInNft = true
            return 'middleware.js'
          }
          return file
        })

        if (hasProxyJsInNft) {
          await fs.writeFile(
            path.join(distDir, SERVER_DIRECTORY, 'middleware.js.nft.json'),
            JSON.stringify(middlewareNft)
          )
        }
      }

      if (isCompileMode) {
        Log.info(
          `Build ran with "compile" mode, to finalize the build run either "generate" or "generate-env" mode as well`
        )
      }

      if (config.output === 'export') {
        // TODO: When writeFullyStaticExport doesn't fail when staticWorker is passed moved this after writeFullyStaticExport.
        // End the worker here when it's output: export.
        await staticWorker.shutdown()
        staticWorker = undefined! // Reset staticWorker to make sure it does not end in `finally`

        await nextBuildSpan
          .traceChild('output-export-full-static-export')
          .traceAsyncFn(async () => {
            await writeFullyStaticExport(
              config,
              dir,
              enabledDirectories,
              configOutDir,
              nextBuildSpan,
              appDirOnly,
              bundler,
              {
                pendingShutdown: shutdownPromise,
                workerKillBudget,
                forkServer: staticWorkerForkServer,
              }
              // staticWorker
            )
          })
      }

      // This should come after output: export handling but before
      // output: standalone, in the future output: standalone might
      // not be allowed if an adapter with onBuildComplete is configured
      if (adapter) {
        await nextBuildSpan
          .traceChild('adapter-handle-build-complete')
          .traceAsyncFn(async () => {
            await handleBuildComplete({
              dir,
              distDir,
              config,
              capabilities: adapterCapabilities,
              appType,
              buildId,
              bundler,
              configOutDir: path.join(dir, configOutDir),
              staticPages,
              serverPropsPages,
              nextVersion: process.env.__NEXT_VERSION as string,
              repoRoot: config.repoRoot,
              outputFileTracingRoot,
              hasInstrumentationHook,
              previewProps,
              adapter,
              pageKeys: pageKeys.pages,
              appPageKeys: emittedAppPageKeys,
              routesManifest,
              prerenderManifest,
              middlewareManifest,
              functionsConfigManifest,
              hasStatic404: useStaticPages404,
              hasStatic500: useDefaultStatic500,
              requiredServerFiles: requiredServerFilesManifest.files,
            })
          })
      }

      if (config.output === 'standalone') {
        await nextBuildSpan
          .traceChild('output-standalone')
          .traceAsyncFn(async () => {
            await writeStandaloneDirectory(
              nextBuildSpan,
              distDir,
              pageKeys,
              emittedAppPageKeys,
              outputFileTracingRoot,
              requiredServerFilesManifest,
              middlewareManifest,
              functionsConfigManifest.functions['/_middleware'],
              hasInstrumentationHook,
              staticPages,
              loadedEnvFiles,
              appDir
            )
          })
      }

      finishSpinner(
        postBuildSpinner,
        `Finalizing page optimization in ${hrtimeDurationToString(process.hrtime(finalizingPageOptimizationStart))}`
      )
      console.log()

      if (debugOutput) {
        nextBuildSpan
          .traceChild('print-custom-routes')
          .traceFn(() =>
            printCustomRoutes({ redirects, onMatchHeaders, rewrites, headers })
          )
      }

      await nextBuildSpan.traceChild('print-tree-view').traceAsyncFn(() =>
        printTreeView(pageKeys, pageInfos, {
          pagesDir,
          useStaticPages404,
          pageExtensions: config.pageExtensions,
          buildManifest,
          middlewareManifest,
          functionsConfigManifest,
          hasGSPAndRevalidateZero,
        })
      )

      if (process.env.NEXT_PRIVATE_DEBUG_PARAM_MATCHING) {
        printPrerenderMatchers(prerenderManifest, routesManifest.dynamicRoutes)
      }

      await nextBuildSpan
        .traceChild('telemetry-flush')
        .traceAsyncFn(() => telemetry.flush())

      await shutdownPromise

      if (NextBuildContext.analyze) {
        const analyzeDir = path.join(distDir, 'diagnostics/analyze')
        await cp(path.join(__dirname, '../bundle-analyzer'), analyzeDir, {
          recursive: true,
        })

        await mkdir(path.join(analyzeDir, 'data'), {
          recursive: true,
        })

        const routes = readAnalyzeRoutes(path.join(analyzeDir, 'data'))

        // Capture this build alongside any prior builds so the analyzer UI
        // can offer it as a comparison baseline in the future.
        writeAnalyzeSnapshot({
          projectDir: dir,
          analyzeDir,
          routes,
          appDirOnly,
          noMangling: NextBuildContext.noMangling ?? false,
        })
      }

      await pendingUpgradeNudge
    })
  } catch (e) {
    if (
      isError(e) &&
      e.code === 'NEXT_EXPORT_ERROR' &&
      (e as { isPrerenderEarlyExit?: boolean }).isPrerenderEarlyExit
    ) {
      deferWarningsToExit = true
    }

    // A build can fail before the success path awaits this check. Surface an
    // independent nudge failure so its retry receipt never hides the full
    // reminder on the next build.
    if (pendingUpgradeNudge) {
      try {
        await pendingUpgradeNudge
      } catch (nudgeError) {
        if (nudgeError !== e) {
          Log.error(
            nudgeError instanceof Error
              ? nudgeError.message
              : String(nudgeError)
          )
        }
      }
    }

    const telemetry: Telemetry | undefined = traceGlobals.get('telemetry')
    if (telemetry) {
      telemetry.record(
        eventBuildFailed({
          bundler: getBundlerForTelemetry(bundler),
          errorCode: getErrorCodeForTelemetry(e),
          durationInSeconds: Math.floor((Date.now() - buildStartTime) / 1000),
        })
      )
    }
    throw e
  } finally {
    try {
      // @ts-expect-error Existence of staticWorker is checked here intentionally.
      if (staticWorker) {
        await staticWorker.shutdown()
      }
    } finally {
      // After the static worker: workers spawned by the fork server rely on it
      // to report their exit.
      staticWorkerForkServer?.shutdown()
    }
    // Ensure we wait for lockfile patching if present
    await lockfilePatchPromise.cur

    // Backstop for builds that never reach the post-static-generation flush.
    if (!deferWarningsToExit) {
      flushTurbopackWarnings()
    }

    // Flush telemetry before finishing (waits for async operations like setTimeout in debug mode)
    const telemetry: Telemetry | undefined = traceGlobals.get('telemetry')
    if (telemetry) {
      await telemetry.flush()
    }

    // Ensure all buffered spans are on disk before `uploadTrace` reads the file.
    flushAllTraces()
    teardownTraceSubscriber()

    if (traceUploadUrl && loadedConfig) {
      uploadTrace({
        traceUploadUrl,
        mode: 'build',
        projectDir: dir,
        distDir: getBuildDistDir(loadedConfig),
        isTurboSession: bundler === Bundler.Turbopack,
        sync: true,
      })
    }
  }
}

function errorFromUnsupportedSegmentConfig(): never {
  Log.error(
    `Invalid segment configuration export detected. This can cause unexpected behavior from the configs not being applied. You should see the relevant failures in the logs above. Please fix them to continue.`
  )
  process.exit(1)
}

function getBundlerForTelemetry(bundler: Bundler) {
  switch (bundler) {
    case Bundler.Turbopack:
      return 'turbopack'
    case Bundler.Rspack:
      return 'rspack'
    case Bundler.Webpack:
      return 'webpack'
    default:
      throw new Error(`unknown bundler: ${bundler}`)
  }
}

function getErrorCodeForTelemetry(err: unknown) {
  if (err instanceof Error && 'code' in err && typeof err.code === 'string') {
    return err.code
  }

  if (err instanceof Error) {
    return err.name
  }

  return 'Unknown'
}
