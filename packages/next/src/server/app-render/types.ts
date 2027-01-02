import type { LoadComponentsReturnType } from '../load-components'
import type { ServerRuntime, SizeLimit } from '../../types'
import type {
  ExperimentalConfig,
  NextConfigComplete,
  PrefetchInliningConfig,
  ValidationLevel,
} from '../../server/config-shared'
import type { NextFontManifest } from '../../build/webpack/plugins/next-font-manifest-plugin'
import type { ParsedUrlQuery } from 'querystring'
import type { AppPageModule } from '../route-modules/app-page/module'
import type { DeepReadonly } from '../../shared/lib/deep-readonly'
import type { ImageConfigComplete } from '../../shared/lib/image-config'
import type { __ApiPreviewProps } from '../api-utils'

import s from 'next/dist/compiled/superstruct'
import type { RequestLifecycleOpts } from '../base-server'
import type { InstrumentationOnRequestError } from '../instrumentation/types'
import type { NextRequestHint } from '../web/adapter'
import type { BaseNextRequest } from '../base-http'
import type { IncomingMessage } from 'http'
import type { RenderResumeDataCache } from '../resume-data-cache/resume-data-cache'
import type { ServerCacheStatus } from '../../next-devtools/dev-overlay/cache-indicator'
import type { PrefetchHints } from '../../shared/lib/app-router-types'
import type { AnyStream } from './stream-ops'

const dynamicParamTypesSchema = s.enums([
  'c',
  'ci(..)(..)',
  'ci(.)',
  'ci(..)',
  'ci(...)',
  'oc',
  'd',
  'di(..)(..)',
  'di(.)',
  'di(..)',
  'di(...)',
])

const segmentSchema = s.union([
  s.string(),

  s.tuple([
    // Param name
    s.string(),
    // Param cache key (almost the same as the value, but arrays are
    // concatenated into strings)
    // TODO: We should change this to just be the value. Currently we convert
    // it back to a value when passing to useParams. It only needs to be
    // a string when converted to a a cache key, but that doesn't mean we
    // need to store it as that representation.
    s.string(),
    // Dynamic param type
    dynamicParamTypesSchema,
    // Static siblings at the same URL level. Used by the client router to
    // determine if a prefetch can be reused when navigating to a static
    // sibling of a dynamic route. null means siblings are unknown.
    s.nullable(s.array(s.string())),
  ]),
])

// The parallel routes of a FlightRouterState segment: an array of
// `[parallelRouteKey, subtree]` tuples. Enforces the invariants documented on
// `FlightRouterStateParallelRoutes`: `children` (if present) is at index 0,
// and each slot key appears at most once.
const flightRouterStateParallelRoutesSchema = s.refine(
  s.array(s.tuple([s.string(), s.lazy(() => flightRouterStateSchema)])),
  'FlightRouterStateParallelRoutes',
  (parallelRoutes: Array<[string, unknown]>) => {
    const seen = new Set<string>()
    for (let i = 0; i < parallelRoutes.length; i++) {
      const key = parallelRoutes[i][0]
      if (key === 'children' && i !== 0) {
        return `Expected the "children" parallel route to be at index 0, but found it at index ${i}`
      }
      if (seen.has(key)) {
        return `Expected parallel route keys to be unique, but found duplicate key "${key}"`
      }
      seen.add(key)
    }
    return true
  }
)

// unfortunately the tuple is not understood well by Describe so we have to
// use any here. This does not have any impact on the runtime type since the validation
// does work correctly.
export const flightRouterStateSchema: s.Describe<any> = s.tuple([
  segmentSchema,
  flightRouterStateParallelRoutesSchema,
  s.optional(s.nullable(s.tuple([s.string(), s.string()]))),
  s.optional(
    s.nullable(
      s.union([
        s.literal('refetch'),
        s.literal('inside-shared-layout'),
        s.literal('metadata-only'),
      ])
    )
  ),
  s.optional(s.nullable(s.number())),
  s.optional(s.string()),
])

export type ServerOnInstrumentationRequestError = (
  error: unknown,
  // The request could be middleware, node server or web server request,
  // we normalized them into an aligned format to `onRequestError` API later.
  request: NextRequestHint | BaseNextRequest | IncomingMessage,
  errorContext: Parameters<InstrumentationOnRequestError>[2],
  silenceLog: boolean
) => void | Promise<void>

export interface RenderOptsPartial {
  dir?: string
  previewProps: __ApiPreviewProps | undefined
  err?: Error | null
  basePath: string
  cacheComponents: boolean
  partialPrefetching?: NextConfigComplete['partialPrefetching']
  validationLevel: ValidationLevel
  trailingSlash: boolean
  images: ImageConfigComplete
  supportsDynamicResponse: boolean
  runtime?: ServerRuntime
  serverComponents?: boolean
  enableTainting?: boolean
  assetPrefix?: string
  crossOrigin?: '' | 'anonymous' | 'use-credentials' | undefined
  nextFontManifest?: DeepReadonly<NextFontManifest>
  botType?: 'dom' | 'html' | undefined
  serveStreamingMetadata?: boolean
  incrementalCache?: import('../lib/incremental-cache').IncrementalCache
  cacheLifeProfiles: import('../config-shared').ResolvedCacheLifeProfiles
  staticPageGenerationTimeout: number
  isOnDemandRevalidate?: boolean
  setCacheStatus?: (status: ServerCacheStatus, htmlRequestId: string) => void
  setIsrStatus?: (key: string, value: boolean | undefined) => void
  setReactDebugChannel?: (
    debugChannel: { readable: AnyStream },
    htmlRequestId: string,
    requestId: string
  ) => void
  sendErrorsToBrowser?: (
    errorsRscStream: AnyStream,
    htmlRequestId: string
  ) => void
  isBuildTimePrerendering?: boolean
  nextConfigOutput?: 'standalone' | 'export'
  onInstrumentationRequestError?: (
    error: unknown,
    errorContext: Parameters<InstrumentationOnRequestError>[2],
    silenceLog: boolean
  ) => void | Promise<void>
  isDraftMode?: boolean
  onUpdateCookies?: (cookies: string[]) => void
  loadConfig?: (
    phase: string,
    dir: string,
    customConfig?: object | null,
    rawConfig?: boolean,
    silent?: boolean
  ) => Promise<NextConfigComplete>
  serverActions?: {
    bodySizeLimit?: SizeLimit
    allowedOrigins?: string[]
  }
  logServerFunctions?: boolean
  params?: ParsedUrlQuery
  isPrefetch?: boolean
  experimental: {
    /**
     * When true, it indicates that the current page supports partial
     * prerendering.
     */
    isRoutePPREnabled?: boolean
    expireTime: number | undefined
    staleTimes: ExperimentalConfig['staleTimes'] | undefined
    clientTraceMetadata: string[] | undefined

    /**
     * The origins that are allowed to write the rewritten headers when
     * performing a non-relative rewrite. When undefined, no non-relative
     * rewrites will get the rewrite headers.
     */
    clientParamParsingOrigins: string[] | undefined
    dynamicOnHover: boolean
    optimisticRouting: boolean
    parallelRouteMetadata: boolean
    inlineCss: boolean
    prefetchInlining: PrefetchInliningConfig
    authInterrupts: boolean
    reactBrowserBailout: boolean
    serverComponentsHmrCancellation?: boolean
    useCacheTimeout: number
    durableUseCacheEntries: boolean

    /**
     * The maximum size (in bytes) of the postponed state body for PPR resume
     * requests. Used to calculate decompression limits (5x this value).
     */
    maxPostponedStateSizeBytes: number | undefined

    /**
     * Whether the Resume Data Cache should be persisted without compression.
     */
    disableResumeDataCacheCompression: boolean

    /**
     * Whether the Instant Navigation Testing API is exposed (dev mode or the
     * `exposeTestingApiInProductionBuild` flag). When true, the prerendered
     * shell and dynamic renders embed a cookie-guarded bootstrap script that
     * drives instant navigation tests.
     */
    exposeTestingApi: boolean

    /**
     * Whether React should stream its instruction set as data, applied by the
     * standalone browser runtime asset, instead of as inline `<script>` tags.
     */
    externalBrowserRuntime: boolean
  }
  postponed?: string

  /**
   * A prefilled resume data cache. This was either generated for this page
   * during dev warmup, or when a page with defined params was previously
   * prerendered, and now its matching optional fallback shell is prerendered.
   */
  renderResumeDataCache?: RenderResumeDataCache

  /**
   * When true, the page will be rendered using the static rendering to detect
   * any dynamic API's that would have stopped the page from being fully
   * statically generated.
   */
  isDebugDynamicAccesses?: boolean

  /**
  /**
   * The maximum length of the headers that are emitted by React and added to
   * the response.
   */
  reactMaxHeadersLength: number | undefined

  /**
   * Per-route prefetch hints from prefetch-hints.json.
   * Loaded at server startup from the build output.
   */
  prefetchHints?: Record<string, PrefetchHints>

  /** Parameters whose novel values are rejected by routing. */
  notFoundParams?: readonly string[]

  /**
   * When true, the page is prerendered as a fallback shell, while allowing any
   * dynamic accesses to result in an empty shell. This is the case when there
   * are also routes prerendered with a more complete set of params.
   * Prerendering those routes would catch any invalid dynamic accesses.
   */
  allowEmptyStaticShell?: boolean

  /**
   * When true, attempt to run build-time instant validation for this prerender.
   * Only the first prerender per page sets this, since validation uses
   * instant.unstable_samples and is independent of actual route params.
   */
  runInstantValidation?: boolean

  /**
   * When true, a fallback shell produced for this render could later be
   * upgraded to a concrete version (at least one of its fallback params is a
   * candidate enumerated by `generateStaticParams`). Only such shells are
   * flagged `isUpgradeableISRFallback` so the client retries the prefetch; a route that
   * can never upgrade (no `generateStaticParams`) is left unflagged.
   */
  isFallbackUpgradeable?: boolean
}

export type RenderOpts = LoadComponentsReturnType<AppPageModule> &
  RenderOptsPartial &
  RequestLifecycleOpts

export type PreloadCallbacks = (() => void)[]
