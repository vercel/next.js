import type { LoaderTree } from '../../server/lib/app-dir-module'
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { FallbackRouteParam } from '../static-paths/types'

import {
  AppPageRouteModule,
  type AppPageRouteHandlerContext,
  type DevRenderContext,
  type RouteMatch,
} from '../../server/route-modules/app-page/module.compiled' with {
  'turbopack-transition': 'next-ssr',
}
import { createDevRenderContext } from '../../server/route-modules/app-page/dev-render-context' with {
  'turbopack-transition': 'next-server-utility',
}

import { RouteKind } from '../../server/route-kind' with {
  'turbopack-transition': 'next-server-utility',
}

import { getRevalidateReason } from '../../server/instrumentation/utils' with {
  'turbopack-transition': 'next-server-utility',
}
import {
  getTracer,
  SpanStatusCode,
  type Span,
} from '../../server/lib/trace/tracer' with {
  'turbopack-transition': 'next-server-utility',
}
import type { RequestMeta } from '../../server/request-meta'
import {
  addRequestMeta,
  getRequestMeta,
  setRequestMeta,
} from '../../server/request-meta' with {
  'turbopack-transition': 'next-server-utility',
}
import { BaseServerSpan } from '../../server/lib/trace/constants' with {
  'turbopack-transition': 'next-server-utility',
}
import { stripFlightHeaders } from '../../server/app-render/strip-flight-headers' with {
  'turbopack-transition': 'next-server-utility',
}
import {
  parseRequestHeaders,
  type ParsedRequestHeaders,
} from '../../server/route-modules/app-page/parse-request-headers' with {
  'turbopack-transition': 'next-server-utility',
}
import {
  NodeNextRequest,
  NodeNextResponse,
} from '../../server/base-http/node' with {
  'turbopack-transition': 'next-server-utility',
}
import { isRSCRequestHeader } from '../../server/lib/is-rsc-request' with {
  'turbopack-transition': 'next-server-utility',
}
import { isNonHtmlSecFetchDest } from '../../server/lib/is-non-html-sec-fetch-dest' with {
  'turbopack-transition': 'next-server-utility',
}
import { UNDERSCORE_NOT_FOUND_ROUTE } from '../../shared/lib/entry-constants' with {
  'turbopack-transition': 'next-server-utility',
}
import {
  getFallbackRouteParams,
  getPlaceholderFallbackRouteParams,
  getStagedFallbackParams,
  buildDynamicSegmentPlaceholder,
  createOpaqueFallbackRouteParams,
  type OpaqueFallbackRouteParams,
} from '../../server/request/fallback-params' with {
  'turbopack-transition': 'next-server-utility',
}
import { setManifestsSingleton } from '../../server/app-render/manifests-singleton' with {
  'turbopack-transition': 'next-server-utility',
}
import { shouldServeStreamingMetadata } from '../../server/lib/streaming-metadata' with {
  'turbopack-transition': 'next-server-utility',
}
import { normalizeAppPath } from '../../shared/lib/router/utils/app-paths' with {
  'turbopack-transition': 'next-server-utility',
}
import { parseNormalizedAppRoute } from '../../shared/lib/router/routes/app' with {
  'turbopack-transition': 'next-server-utility',
}
import { getServerActionRequestMetadata } from '../../server/lib/server-action-request-meta' with {
  'turbopack-transition': 'next-server-utility',
}
import {
  RSC_HEADER,
  NEXT_PRELUDE_METADATA_HEADER,
  NEXT_ROUTER_PREFETCH_HEADER,
  NEXT_ROUTER_PREFETCH_STATIC,
  NEXT_ROUTER_SEGMENT_PREFETCH_HEADER,
  NEXT_INSTANT_TEST_COOKIE,
  NEXT_IS_PRERENDER_HEADER,
  NEXT_DID_POSTPONE_HEADER,
  RSC_CONTENT_TYPE_HEADER,
  NEXT_RSC_UNION_QUERY,
} from '../../client/components/app-router-headers' with {
  'turbopack-transition': 'next-server-utility',
}
import { getBotType } from '../../shared/lib/router/utils/is-bot' with {
  'turbopack-transition': 'next-server-utility',
}
import {
  CachedRouteKind,
  IncrementalCacheKind,
  type CachedAppPageValue,
  type ResponseCacheEntry,
  type ResponseGenerator,
} from '../../server/response-cache' with {
  'turbopack-transition': 'next-server-utility',
}
import { toResponseCacheEntry } from '../../server/response-cache/utils' with {
  'turbopack-transition': 'next-server-utility',
}
import { FallbackMode, parseFallbackField } from '../../lib/fallback' with {
  'turbopack-transition': 'next-server-utility',
}
import RenderResult, {
  type PrerenderFailure,
} from '../../server/render-result' with {
  'turbopack-transition': 'next-server-utility',
}
import {
  CACHE_ONE_YEAR_SECONDS,
  HTML_CONTENT_TYPE_HEADER,
  NEXT_CACHE_TAGS_HEADER,
  NEXT_NAV_DEPLOYMENT_ID_HEADER,
  NEXT_RESUME_HEADER,
  NEXT_RESUME_STATE_LENGTH_HEADER,
  TEXT_PLAIN_CONTENT_TYPE_HEADER,
} from '../../lib/constants' with {
  'turbopack-transition': 'next-server-utility',
}
import type { CacheControl } from '../../server/lib/cache-control'
import { ENCODED_TAGS } from '../../server/stream-utils/encoded-tags' with {
  'turbopack-transition': 'next-server-utility',
}
import { sendRenderResult } from '../../server/send-payload' with {
  'turbopack-transition': 'next-server-utility',
}
import { NoFallbackError } from '../../shared/lib/no-fallback-error.external' with {
  'turbopack-transition': 'next-server-utility',
}
import { isRouteCacheOwner } from '../../server/lib/route-cache-key' with {
  'turbopack-transition': 'next-server-utility',
}
import { getRscPrerenderCompleteness } from '../../server/lib/prerender-rsc-completeness' with {
  'turbopack-transition': 'next-server-utility',
}
import { parseMaxPostponedStateSize } from '../../shared/lib/size-limit' with {
  'turbopack-transition': 'next-server-utility',
}
import {
  getMaxPostponedStateSize,
  getPostponedStateExceededErrorMessage,
  readBodyWithSizeLimit,
} from '../../server/lib/postponed-request-body' with {
  'turbopack-transition': 'next-server-utility',
}
import { parseUrl } from '../../lib/url' with {
  'turbopack-transition': 'next-server-utility',
}

import * as entryBase from '../../server/app-render/entry-base' with {
  'turbopack-transition': 'next-server-utility',
}
import { RedirectStatusCode } from '../../client/components/redirect-status-code' with {
  'turbopack-transition': 'next-server-utility',
}
import { InvariantError } from '../../shared/lib/invariant-error' with {
  'turbopack-transition': 'next-server-utility',
}
import { scheduleOnNextTick } from '../../lib/scheduler' with {
  'turbopack-transition': 'next-server-utility',
}
import { getSegmentParam } from '../../shared/lib/router/utils/get-segment-param' with {
  'turbopack-transition': 'next-server-utility',
}
import { createTurbopackBootstrapStreamForPage } from '../../server/app-render/turbopack-bootstrap-script' with {
  'turbopack-transition': 'next-server-utility',
}
import { getScriptNonceFromHeaders } from '../../server/app-render/get-script-nonce-from-header' with {
  'turbopack-transition': 'next-server-utility',
}
import {
  getPageMarkdownExport,
  isGeneratedParams,
  MARKDOWN_CONTENT_TYPE,
  matchPageParams,
  prefersMarkdown,
  readPrerenderedMarkdown,
  resolveMarkdown,
} from '../../server/lib/accept-markdown' with {
  'turbopack-transition': 'next-server-utility',
}

type AppPageRenderOperation = 'render' | 'prerender'

/**
 * Builds the cache key for the most complete prerenderable shell we can derive
 * from the shell that matched this request. Only params that can still be
 * filled by `generateStaticParams` are substituted; fully dynamic params stay
 * as placeholders so a request like `/c/foo` can complete `/[one]/[two]` into
 * `/c/[two]` rather than `/c/foo`.
 */
function buildCompletedShellCacheKey(
  fallbackPathname: string,
  remainingPrerenderableParams: readonly FallbackRouteParam[],
  params: Record<string, undefined | string | string[]> | undefined
): string {
  const prerenderableParamsByName = new Map(
    remainingPrerenderableParams.map((param) => [param.paramName, param])
  )

  return (
    fallbackPathname
      .split('/')
      .map((segment) => {
        const segmentParam = getSegmentParam(segment)
        if (!segmentParam) {
          return segment
        }

        const remainingParam = prerenderableParamsByName.get(
          segmentParam.paramName
        )
        if (!remainingParam) {
          return segment
        }

        const value = params?.[remainingParam.paramName]
        if (!value) {
          return segment
        }

        const encodedValue = Array.isArray(value)
          ? value.map((item) => encodeURIComponent(item)).join('/')
          : encodeURIComponent(value)

        return segment.replace(
          buildDynamicSegmentPlaceholder(remainingParam),
          encodedValue
        )
      })
      .join('/') || '/'
  )
}

// This implementation is imported by every route-specific app-page wrapper.
export function createAppPageEntrypoint({
  tree,
  page,
  pathname,
  require: __next_app_require__,
  loadChunk: __next_app_load_chunk__,
  interopDefault,
}: {
  tree: LoaderTree
  page: string
  pathname: string
  require: (id: string | number) => unknown
  loadChunk: (id: string | number) => Promise<unknown>
  interopDefault: typeof import('../../server/app-render/interop-default').interopDefault
}) {
  const __next_app__ = {
    require: __next_app_require__,
    loadChunk: __next_app_load_chunk__,
  }

  const routeModule = new AppPageRouteModule({
    definition: {
      kind: RouteKind.APP_PAGE,
      page,
      pathname,
      // The following aren't used in production.
      bundlePath: '',
      filename: '',
      appPaths: [],
    },
    userland: {
      loaderTree: tree,
    },
    distDir: process.env.__NEXT_RELATIVE_DIST_DIR || '',
    relativeProjectDir: process.env.__NEXT_RELATIVE_PROJECT_DIR || '',
  })

  let srcPage = page
  // turbopack doesn't normalize `/index` in the page name
  // so we need to to process dynamic routes properly
  // TODO: fix turbopack providing differing value from webpack
  if (process.env.TURBOPACK) {
    srcPage = srcPage.replace(/\/index$/, '') || '/'
  } else if (srcPage === '/index') {
    // we always normalize /index specifically
    srcPage = '/'
  }

  const normalizedSrcPage = normalizeAppPath(srcPage)

  // The legacy prerender manifest says whether unmatched values return 404,
  // but does not list all of the route's parameter names. Read them from the
  // route pattern once, since the names do not depend on the request.
  const routeParamNames = parseNormalizedAppRoute(
    normalizedSrcPage
  ).dynamicSegments.map((segment) => segment.param.paramName)

  async function handler(
    req: IncomingMessage,
    res: ServerResponse,
    ctx: {
      waitUntil?: (prom: Promise<void>) => void
      requestMeta?: RequestMeta
    }
  ) {
    if (ctx.requestMeta) {
      setRequestMeta(req, ctx.requestMeta)
    }

    if (routeModule.isDev) {
      addRequestMeta(
        req,
        'devRequestTimingInternalsEnd',
        process.hrtime.bigint()
      )
    }
    const isMinimalMode = Boolean(getRequestMeta(req, 'minimalMode'))

    // Capture the request target before `prepare()` runs, since route
    // normalization (e.g. `normalizeCdnUrl`) rewrites `req.url` and would
    // otherwise change the `http.target` span attribute. This mirrors
    // `BaseServer.handleRequest`, which records the target before normalization.
    const httpTarget = req.url

    const multiZoneDraftMode =
      // TODO(as-any): pre-existing cast, not yet reviewed
      // eslint-disable-next-line @next/internal/no-as-any
      process.env.__NEXT_MULTI_ZONE_DRAFT_MODE as any as boolean

    // Registering `instrumentation.ts` usually installs the tracer provider, so
    // do it before starting the request span. The span is started before
    // `prepare`, so route module preparation is part of the request's trace.
    // When this request triggers registration, the lifecycle spans of
    // `instrumentation.ts` are emitted inside the request span.
    const { instrumentation } = await routeModule.ensureInstrumentation(req, {
      deferSpans: true,
    })
    return routeModule.traceRequest(
      req,
      {
        tracer: getTracer(),
        spanName: `${req.method || 'GET'} ${srcPage}`,
        httpTarget,
        instrumentation,
      },
      (requestSpan, requestRootSpan) =>
        handleRequest(
          req,
          res,
          ctx,
          isMinimalMode,
          multiZoneDraftMode,
          requestSpan,
          requestRootSpan
        )
    )
  }

  async function handleRequest(
    req: IncomingMessage,
    res: ServerResponse,
    ctx: {
      waitUntil?: (prom: Promise<void>) => void
      requestMeta?: RequestMeta
    },
    isMinimalMode: boolean,
    multiZoneDraftMode: boolean,
    requestSpan: Span | undefined,
    requestRootSpan: Span | undefined
  ) {
    // Dev passes the selected shell's staged params from base-server. Each
    // render selects its own map without changing this adapter input.
    const incomingStagedFallbackParams =
      getRequestMeta(req, 'stagedFallbackParams') ?? null

    const prepareResult = await routeModule.prepare(req, res, {
      srcPage,
      multiZoneDraftMode,
    })

    if (!prepareResult) {
      res.statusCode = 400
      res.end('Bad Request')
      ctx.waitUntil?.(Promise.resolve())
      return null
    }

    const {
      buildId,
      query,
      params,
      pageIsDynamic,
      buildManifest,
      nextFontManifest,
      reactLoadableManifest,
      serverActionsManifest,
      clientReferenceManifest,
      subresourceIntegrityManifest,
      prerenderManifest,
      prefetchHintsManifest,
      isDraftMode,
      resolvedPathname,
      revalidateOnlyGenerated,
      routerServerContext,
      nextConfig,
      parsedUrl,
      interceptionRoutePatterns,
      deploymentId,
      clientAssetToken,
      previewProps,
    } = prepareResult

    let { isOnDemandRevalidate } = prepareResult

    // We use the resolvedPathname instead of the parsedUrl.pathname because it
    // is not rewritten as resolvedPathname is. This will ensure that the correct
    // prerender info is used instead of using the original pathname as the
    // source.
    const prerenderMatch = routeModule.match(
      resolvedPathname,
      prerenderManifest
    )
    const prerenderInfo = prerenderMatch?.route ?? null

    // A sibling's prerender must not change this route's rendering mode or
    // supply prefetch metadata for its response.
    const prerenderedRoute =
      routeModule.isDev ||
      isRouteCacheOwner(
        resolvedPathname,
        routeModule.cacheOwner,
        prerenderManifest.routes[resolvedPathname]
      )
        ? prerenderManifest.routes[resolvedPathname]
        : undefined
    const isPrerendered = Boolean(prerenderedRoute)

    const userAgent = req.headers['user-agent'] || ''
    const botType = getBotType(userAgent)

    // Static prefetches include segment requests and legacy loading-boundary
    // prefetches.
    const isStaticPrefetchRequest =
      getRequestMeta(req, 'isPrefetchRSCRequest') ??
      // Runtime prefetches use the other values, so they're excluded.
      req.headers[NEXT_ROUTER_PREFETCH_HEADER] === NEXT_ROUTER_PREFETCH_STATIC

    // NOTE: Don't delete headers[RSC] yet, it still needs to be used in renderToHTML later

    const isRSCRequest =
      getRequestMeta(req, 'isRSCRequest') ??
      isRSCRequestHeader(req.headers[RSC_HEADER])

    // Captured before Flight headers are stripped below: router requests of
    // any kind never receive an `experimental.acceptMarkdown` alternate.
    const isRouterRequest =
      isRSCRequest ||
      isStaticPrefetchRequest ||
      req.headers[NEXT_ROUTER_PREFETCH_HEADER] !== undefined ||
      req.headers[NEXT_ROUTER_SEGMENT_PREFETCH_HEADER] !== undefined ||
      // `_rsc` is removed from `query` before it reaches the route module.
      getRequestMeta(req, 'cacheBustingSearchParam') !== undefined ||
      Boolean(parseUrl(req.url || '')?.searchParams.has(NEXT_RSC_UNION_QUERY))

    const serverActionRequestMetadata = getServerActionRequestMetadata(req)
    const { isPossibleServerAction } = serverActionRequestMetadata

    // For subresource requests (e.g. images or fonts), return plain text 404
    // instead of rendering the not-found route.
    if (
      normalizedSrcPage === UNDERSCORE_NOT_FOUND_ROUTE &&
      (req.method === 'GET' || req.method === 'HEAD') &&
      !isRSCRequest &&
      isNonHtmlSecFetchDest(req.headers['sec-fetch-dest'])
    ) {
      res.statusCode = 404
      res.setHeader(
        'Cache-Control',
        'private, no-cache, no-store, max-age=0, must-revalidate'
      )
      res.setHeader('Content-Type', 'text/plain; charset=utf-8')
      res.end('Not Found')
      ctx.waitUntil?.(Promise.resolve())
      return null
    }

    const isPPREnabled: boolean = Boolean(nextConfig.cacheComponents)

    // Stash postponed state for server actions when in minimal mode.
    // We extract it here so the RDC is available for the re-render after the action completes.
    const resumeStateLengthHeader = req.headers[NEXT_RESUME_STATE_LENGTH_HEADER]
    if (
      isMinimalMode &&
      !getRequestMeta(req, 'postponed') &&
      isPPREnabled &&
      isPossibleServerAction &&
      resumeStateLengthHeader &&
      typeof resumeStateLengthHeader === 'string'
    ) {
      const stateLength = parseInt(resumeStateLengthHeader, 10)
      const { maxPostponedStateSize, maxPostponedStateSizeBytes } =
        getMaxPostponedStateSize(nextConfig.experimental.maxPostponedStateSize)

      if (!isNaN(stateLength) && stateLength > 0) {
        if (stateLength > maxPostponedStateSizeBytes) {
          res.statusCode = 413
          res.end(getPostponedStateExceededErrorMessage(maxPostponedStateSize))
          ctx.waitUntil?.(Promise.resolve())
          return null
        }

        // Calculate max total body size to prevent buffering excessively large
        // payloads before the action handler checks. We use stateLength (not
        // maxPostponedStateSizeBytes) so the postponed state doesn't eat into
        // the action body budget - it's already validated above.
        const defaultActionBodySizeLimit = '1 MB'
        const actionBodySizeLimit =
          nextConfig.experimental.serverActions?.bodySizeLimit ??
          defaultActionBodySizeLimit
        const actionBodySizeLimitBytes =
          actionBodySizeLimit !== defaultActionBodySizeLimit
            ? (
                require('next/dist/compiled/bytes') as typeof import('next/dist/compiled/bytes')
              ).parse(actionBodySizeLimit)
            : 1024 * 1024 // 1 MB
        const maxTotalBodySize = stateLength + actionBodySizeLimitBytes

        const fullBody = await readBodyWithSizeLimit(req, maxTotalBodySize)
        if (fullBody === null) {
          res.statusCode = 413
          res.end(
            `Request body exceeded limit. ` +
              `To configure the body size limit for Server Actions, see: https://nextjs.org/docs/app/api-reference/next-config-js/serverActions#bodysizelimit`
          )
          ctx.waitUntil?.(Promise.resolve())
          return null
        }

        if (fullBody.length >= stateLength) {
          // Extract postponed state from the beginning
          const postponedState = fullBody
            .subarray(0, stateLength)
            .toString('utf8')
          addRequestMeta(req, 'postponed', postponedState)

          // Store the remaining action body for the action handler
          const actionBody = fullBody.subarray(stateLength)
          addRequestMeta(req, 'actionBody', actionBody)
        } else {
          throw new Error(
            `invariant: expected ${stateLength} bytes of postponed state but only received ${fullBody.length} bytes`
          )
        }
      }
    }

    if (
      typeof getRequestMeta(req, 'postponed') !== 'string' &&
      isPPREnabled &&
      req.headers[NEXT_RESUME_HEADER] === '1' &&
      req.method === 'POST'
    ) {
      const { maxPostponedStateSize, maxPostponedStateSizeBytes } =
        getMaxPostponedStateSize(nextConfig.experimental.maxPostponedStateSize)

      // Decode the postponed state from the request body, it will come as
      // an array of buffers, so collect them and then concat them to form
      // the string.
      const body = await readBodyWithSizeLimit(req, maxPostponedStateSizeBytes)
      if (body === null) {
        res.statusCode = 413
        res.end(getPostponedStateExceededErrorMessage(maxPostponedStateSize))
        ctx.waitUntil?.(Promise.resolve())
        return null
      }
      const postponed = body.toString('utf8')

      addRequestMeta(req, 'postponed', postponed)
    }

    // When enabled, this will allow the use of the `?__nextppronly` query to
    // enable debugging of the static shell.
    const hasDebugStaticShellQuery =
      process.env.__NEXT_EXPERIMENTAL_STATIC_SHELL_DEBUGGING === '1' &&
      typeof query.__nextppronly !== 'undefined' &&
      isPPREnabled

    // When enabled, this will allow the use of the `?__nextppronly` query
    // to enable debugging of the fallback shell.
    const hasDebugFallbackShellQuery =
      hasDebugStaticShellQuery && query.__nextppronly === 'fallback'

    // Whether the testing API is exposed (dev mode or explicit flag)
    const exposeTestingApi =
      nextConfig.cacheComponents === true &&
      (routeModule.isDev === true ||
        nextConfig.experimental.exposeTestingApiInProductionBuild === true)

    // Enable the Instant Navigation Testing API. Renders only the prefetched
    // portion of the page, excluding dynamic content. This allows tests to
    // assert on the prefetched UI state deterministically.
    //
    // The instant test cookie is sent automatically with all requests while a
    // navigation lock is held. We treat a request as a test render when the
    // cookie is present and either:
    // - it's a document request (no RSC header) — covers MPA navigations
    // - it's a prefetch RSC request — covers client-side prefetches
    // Regular RSC navigation requests proceed normally even during a locked
    // scope; blocking happens on the client side.
    const isInstantNavigationTest =
      exposeTestingApi &&
      typeof req.headers.cookie === 'string' &&
      req.headers.cookie.includes(NEXT_INSTANT_TEST_COOKIE + '=') &&
      (!isRSCRequestHeader(req.headers[RSC_HEADER]) ||
        req.headers[NEXT_ROUTER_PREFETCH_HEADER] ===
          NEXT_ROUTER_PREFETCH_STATIC)

    const isDebugStaticShell: boolean =
      (hasDebugStaticShellQuery || isInstantNavigationTest) && isPPREnabled

    // We should enable debugging dynamic accesses when the static shell
    // debugging has been enabled and we're also in development mode.
    const isDebugDynamicAccesses =
      isDebugStaticShell && routeModule.isDev === true

    const isDebugFallbackShell = hasDebugFallbackShellQuery && isPPREnabled
    const isDebugPrerender =
      isDebugStaticShell || isDebugDynamicAccesses || isDebugFallbackShell

    // If we're in minimal mode, then try to get the postponed information from
    // the request metadata. If available, use it for resuming the postponed
    // render.
    const minimalPostponed = isPPREnabled
      ? getRequestMeta(req, 'postponed')
      : undefined
    // An empty string requests a dynamic render without cached postponed state.
    const hasPostponedState = typeof minimalPostponed === 'string'

    const prerenderManifestEntry =
      prerenderedRoute ?? prerenderInfo ?? undefined
    const isEnsureStaticPage =
      prerenderManifestEntry?._isEnsureStaticPage === true

    const isDynamicRSCRequest =
      isPPREnabled &&
      isRSCRequest &&
      !isStaticPrefetchRequest &&
      // In minimal mode, supplied postponed state takes precedence over
      // `prerenderedRoute?.prefetchDataRoute`. The build sets that value when it emits a
      // complete RSC file. Revalidation can produce a partial result for the
      // same route. The supplied postponed state then requires a dynamic RSC
      // render despite the complete build-time output.
      (isMinimalMode
        ? hasPostponedState
        : !Boolean(prerenderedRoute?.prefetchDataRoute)) &&
      // Do not serve `ensureStatic = "navigation"` with a dynamic response,
      // (we want to do a blocking prerender instead)
      // TODO(ensure-static): express this in a cleaner way
      !isEnsureStaticPage

    // Need to read this before it's stripped by stripFlightHeaders. We don't
    // need to transfer it to the request meta because it's only read
    // within this function; the static segment data should have already been
    // generated, so we will always either return a static response or a 404.
    const rawSegmentPrefetchHeader =
      req.headers[NEXT_ROUTER_SEGMENT_PREFETCH_HEADER]
    const segmentPrefetchHeader =
      getRequestMeta(req, 'segmentPrefetchRSCRequest') ??
      (isStaticPrefetchRequest
        ? typeof rawSegmentPrefetchHeader === 'string'
          ? rawSegmentPrefetchHeader
          : Array.isArray(rawSegmentPrefetchHeader)
            ? rawSegmentPrefetchHeader[0]
            : undefined
        : undefined)

    // TODO: investigate existing bug with shouldServeStreamingMetadata always
    // being true for a revalidate due to modifying the base-server this.renderOpts
    // when fixing this to correct logic it causes hydration issue since we set
    // serveStreamingMetadata to true during export
    const serveStreamingMetadata = !userAgent
      ? true
      : shouldServeStreamingMetadata(userAgent, nextConfig.htmlLimitedBots)

    // A PPR shell has already closed its head before the dynamic render resumes.
    // Blocking metadata resolved during the resume would therefore be emitted
    // after the head, where HTML-limited bots cannot observe it. Bypass the
    // shell so blocking metadata is included in the initial document head.
    const shouldForceDynamicPPRRender = isPPREnabled && !serveStreamingMetadata

    const isSSG = Boolean(
      (prerenderInfo ||
        isPrerendered ||
        prerenderManifest.routes[normalizedSrcPage]) &&
      !shouldForceDynamicPPRRender
    )

    // In development, we always want to generate dynamic HTML.
    const supportsDynamicResponse: boolean =
      // If we're in development, we always support dynamic HTML, unless it's
      // a data request, in which case we only produce static HTML.
      routeModule.isDev === true ||
      // If this is a draft mode request, it supports dynamic HTML.
      isDraftMode ||
      // If this is not SSG or does not have static paths, then it supports
      // dynamic HTML.
      !isSSG ||
      // If this request has provided postponed data, it supports dynamic
      // HTML.
      hasPostponedState ||
      // If this handler supports onCacheEntryV2, then we can only support
      // dynamic responses if it's a dynamic RSC request and not in minimal mode. If it
      // doesn't support it we must fallback to the default behavior.
      (isPPREnabled && getRequestMeta(req, 'onCacheEntryV2')
        ? // In minimal mode, we'll always want to generate a static response
          // which will generate the RDC for the route. When resuming a Dynamic
          // RSC request, we'll pass the minimal postponed data to the render
          // which will trigger the `supportsDynamicResponse` to be true.
          isDynamicRSCRequest && !isMinimalMode
        : // Otherwise, we can support dynamic responses if it's a dynamic RSC request.
          isDynamicRSCRequest)

    const canRenderDynamicRSCForPPRRoute =
      // Prerendered PPR routes served by next start.
      !isMinimalMode &&
      isPPREnabled &&
      isSSG &&
      !routeModule.isDev &&
      !isDraftMode &&
      // Navigations and runtime prefetches.
      req.method === 'GET' &&
      isRSCRequest &&
      !isStaticPrefetchRequest &&
      // Explicit prerender policies keep their existing rendering paths.
      !isEnsureStaticPage &&
      !isOnDemandRevalidate &&
      !isDebugPrerender

    const remainingPrerenderableParams =
      prerenderInfo?.remainingPrerenderableParams ?? []
    const remainingFallbackRouteParams = nextConfig.cacheComponents
      ? (prerenderInfo?.fallbackRouteParams?.filter(
          (param) =>
            !remainingPrerenderableParams.some(
              (prerenderableParam) =>
                prerenderableParam.paramName === param.paramName
            )
        ) ?? [])
      : []
    // Concrete optional routes like `/optional-catchall` can still match their
    // generic shell entry (eg /optional-catchall/[[...slug]]) in the prerender manifest.
    // If the omitted param already resolved to a real prerendered path, keep serving that concrete result.
    const hasOmittedConcreteFallbackParam =
      isPrerendered &&
      remainingPrerenderableParams.some((param) => {
        const value = params?.[param.paramName]
        return value == null || (Array.isArray(value) && value.length === 0)
      })
    const hasUnresolvedRootFallbackParams =
      prerenderInfo?.fallback === null &&
      (prerenderInfo.fallbackRootParams?.length ?? 0) > 0

    // SSG writes and navigation RDC reads use the same shell key. Completion
    // uses the matched shell rather than the fully resolved pathname. A request
    // for `/prefix/c/foo` can complete `/prefix/[one]/[two]` to
    // `/prefix/c/[two]`. This avoids creating an entry for every value of
    // `two`.
    //
    // The completed-shell key also applies when unresolved root params require
    // a blocking render. A source shell cannot be shared across root branches.
    // Completion resolves the params into the key as follows:
    // - Root params and other prerenderable params use concrete values.
    // - Never-prerenderable params remain placeholders.
    // The values of those placeholder params must not partition the cache.
    const fallbackPathname = prerenderMatch
      ? typeof prerenderInfo?.fallback === 'string'
        ? prerenderInfo.fallback
        : prerenderMatch.source
      : null
    let shellCacheKey: string | null = null
    if (
      nextConfig.cacheComponents &&
      // A closed matcher has no fallback shell. Its generated outputs must
      // retain their concrete cache keys.
      prerenderInfo?.fallback !== false &&
      // Never-prerenderable params must stay out of the key even when Partial
      // Prefetching is disabled.
      (nextConfig.partialPrefetching ||
        remainingFallbackRouteParams.length > 0) &&
      fallbackPathname &&
      prerenderInfo?.fallbackRouteParams?.length &&
      !hasOmittedConcreteFallbackParam
    ) {
      const cacheKey = buildCompletedShellCacheKey(
        fallbackPathname,
        remainingPrerenderableParams,
        params
      )

      if (
        cacheKey !== fallbackPathname ||
        remainingFallbackRouteParams.length > 0
      ) {
        shellCacheKey = cacheKey
      }
    }

    let ssgCacheKey: string | null = null
    let usesShellCacheKey = false
    if (
      !isDraftMode &&
      isSSG &&
      !supportsDynamicResponse &&
      !isPossibleServerAction &&
      !hasPostponedState &&
      !isDynamicRSCRequest
    ) {
      if (shellCacheKey !== null) {
        if (
          shellCacheKey !== fallbackPathname ||
          // Explicit revalidation uses the source key because it bypasses the
          // separate fallback lookup below.
          isOnDemandRevalidate ||
          // Requests for the source shell need a key in minimal mode so output
          // handlers can reuse one prerender. Minimal mode bypasses the
          // separate fallback lookup below.
          (isMinimalMode && resolvedPathname === fallbackPathname)
        ) {
          ssgCacheKey = shellCacheKey
          usesShellCacheKey = true
        }
      } else {
        ssgCacheKey = resolvedPathname
      }
    }

    // the staticPathKey differs from ssgCacheKey since
    // ssgCacheKey is null in dev since we're always in "dynamic"
    // mode in dev to bypass the cache. It can also be null for partial
    // fallback shells that should remain shared and must not create a
    // param-specific ISR entry, but we still need to honor fallback handling.
    let staticPathKey = ssgCacheKey
    if (
      !staticPathKey &&
      (routeModule.isDev ||
        (isSSG &&
          pageIsDynamic &&
          prerenderInfo?.fallbackRouteParams?.length &&
          // Server action requests must not get a staticPathKey, otherwise they
          // enter the fallback rendering block below and return the cached HTML
          // shell with the action result appended, instead of responding with
          // just the RSC action result.
          !isPossibleServerAction))
    ) {
      staticPathKey = resolvedPathname
    }

    // The shared prerender produces both HTML and RSC. Requests eligible for a
    // dynamic RSC render keep their original Flight headers here. doRender
    // strips a copy for their prerenders so the dynamic render can use the
    // caller's router state and prefetch stage.
    if (
      !routeModule.isDev &&
      !isDraftMode &&
      isSSG &&
      isRSCRequest &&
      !isDynamicRSCRequest &&
      !canRenderDynamicRSCForPPRRoute
    ) {
      stripFlightHeaders(req.headers)
    }

    const ComponentMod = {
      ...entryBase,
      tree,
      handler,
      routeModule,
      __next_app__,
    }

    // Before rendering (which initializes component tree modules), we have to
    // set the reference manifests to our global store so Server Action's
    // encryption util can access to them at the top level of the page module.
    if (serverActionsManifest && clientReferenceManifest) {
      setManifestsSingleton({
        page: srcPage,
        clientReferenceManifest,
        serverActionsManifest,
      })
    }

    const method = req.method || 'GET'
    const tracer = getTracer()
    const render404 = async () => {
      // TODO: should route-module itself handle rendering the 404
      if (routerServerContext?.render404) {
        await routerServerContext.render404(req, res, parsedUrl, false)
      } else {
        res.statusCode = 404
        res.end('This page could not be found')
      }
      return null
    }

    try {
      const varyHeader = routeModule.getVaryHeader(
        resolvedPathname,
        interceptionRoutePatterns
      )
      res.setHeader('Vary', varyHeader)

      // `experimental.acceptMarkdown`: pages that export `markdown` vary on
      // `Accept` and serve their alternate to `.md` requests. The router
      // marks those (`isMarkdownRequest`), including `Accept: text/markdown`
      // requests that a generated `beforeFiles` rewrite sent to the `.md` URL.
      // Dev has no generated rewrites, so it also negotiates `Accept` here.
      // Production serves the alternate prerendered at build; dev computes
      // it on request. Layouts and the page component don't render.
      if (
        nextConfig.experimental.acceptMarkdown &&
        !nextConfig.cacheComponents &&
        process.env.NEXT_RUNTIME !== 'edge'
      ) {
        const isGetOrHead = method === 'GET' || method === 'HEAD'
        const isMarkdownRequest =
          getRequestMeta(req, 'isMarkdownRequest') === true &&
          // Rewrites can't match on the method, so other requests reach the
          // `.md` URL too: a progressive-enhancement form submission has no
          // `next-action` header. Those are handled like any request to the
          // page, so actions still run.
          isGetOrHead &&
          !isPossibleServerAction
        // The router reports when this path's `.md` URL belongs to something
        // else; the page then serves HTML only.
        const markdownExport =
          getRequestMeta(req, 'isMarkdownAlternateAvailable') === false
            ? undefined
            : await getPageMarkdownExport(tree, normalizedSrcPage)
        if (markdownExport !== undefined) {
          res.setHeader('Vary', `${varyHeader}, Accept`)
        }

        const isNegotiatedInDev =
          routeModule.isDev &&
          markdownExport !== undefined &&
          isGetOrHead &&
          !isRouterRequest &&
          !isPossibleServerAction &&
          !isDraftMode &&
          prefersMarkdown(req.headers.accept)

        // Dev: a `.md` URL that only a dynamic route could alias was routed
        // as-is (see `markdownCandidatePathname`). It's this page's alternate
        // only if the page has one and its route also matches the aliased
        // pathname; otherwise the page renders the `.md` URL normally.
        const markdownCandidate =
          routeModule.isDev &&
          markdownExport !== undefined &&
          isGetOrHead &&
          !isRouterRequest &&
          !isPossibleServerAction &&
          !isDraftMode
            ? getRequestMeta(req, 'markdownCandidatePathname')
            : undefined
        const candidateParams =
          markdownCandidate !== undefined
            ? matchPageParams(normalizedSrcPage, markdownCandidate)
            : undefined
        const markdownParams = candidateParams ?? params ?? {}

        if (
          isMarkdownRequest ||
          isNegotiatedInDev ||
          candidateParams !== undefined
        ) {
          let markdown: string | undefined
          if (markdownExport === undefined) {
            // No alternate: `.md` URLs 404 below.
          } else if (routeModule.isDev) {
            // Match production: only `generateStaticParams` paths have an
            // alternate.
            if (
              !pageIsDynamic ||
              (await isGeneratedParams(tree, markdownParams))
            ) {
              markdown = await resolveMarkdown(
                markdownExport,
                normalizedSrcPage,
                markdownParams as Record<string, string | string[]>
              )
            }
          } else if (isPrerendered) {
            // Only this route's own prerendered artifact can be served.
            markdown = await readPrerenderedMarkdown(
              getRequestMeta(req, 'relativeProjectDir') ||
                routeModule.relativeProjectDir,
              routeModule.distDir,
              resolvedPathname
            )
          }

          if (markdown !== undefined) {
            res.statusCode = 200
            if (routeModule.isDev) {
              res.setHeader('Cache-Control', 'no-store')
            }
            await sendRenderResult({
              req,
              res,
              result: RenderResult.fromStatic(markdown, MARKDOWN_CONTENT_TYPE),
              generateEtags: false,
              poweredByHeader: nextConfig.poweredByHeader,
              cacheControl: routeModule.isDev
                ? undefined
                : { revalidate: false, expire: nextConfig.expireTime },
            })
            ctx.waitUntil?.(Promise.resolve())
            return null
          }

          if (isMarkdownRequest) {
            res.statusCode = 404
            await sendRenderResult({
              req,
              res,
              result: RenderResult.fromStatic(
                'Not Found',
                TEXT_PLAIN_CONTENT_TYPE_HEADER
              ),
              generateEtags: false,
              poweredByHeader: nextConfig.poweredByHeader,
              cacheControl: undefined,
            })
            ctx.waitUntil?.(Promise.resolve())
            return null
          }
        }
      }
      const invokeRouteModule = async (
        span: Span | undefined,
        context: AppPageRouteHandlerContext,
        renderOperation: AppPageRenderOperation
      ) => {
        const result =
          renderOperation === 'prerender'
            ? routeModule.prerender(context)
            : routeModule.render(
                new NodeNextRequest(req),
                new NodeNextResponse(res),
                context
              )

        return result.finally(() => {
          if (!span) return

          span.setAttributes({
            'http.status_code': res.statusCode,
            'next.rsc': isRSCRequest,
          })

          if (res.statusCode && res.statusCode >= 500) {
            // For 5xx status codes: SHOULD be set to 'Error' span status.
            // x-ref: https://opentelemetry.io/docs/specs/semconv/http/http-spans/#status
            span.setStatus({
              code: SpanStatusCode.ERROR,
            })
            // For span status 'Error', SHOULD set 'error.type' attribute.
            span.setAttribute('error.type', res.statusCode.toString())
          }

          const rootSpanAttributes = tracer.getRootSpanAttributes()
          // We were unable to get attributes, probably OTEL is not enabled
          if (!rootSpanAttributes) {
            return
          }

          if (
            rootSpanAttributes.get('next.span_type') !==
            BaseServerSpan.handleRequest
          ) {
            console.warn(
              `Unexpected root span type '${rootSpanAttributes.get(
                'next.span_type'
              )}'. Please report this Next.js issue https://github.com/vercel/next.js`
            )
            return
          }

          const route =
            rootSpanAttributes.get('next.route') || normalizedSrcPage
          const name = isRSCRequest
            ? `RSC ${method} ${route}`
            : `${method} ${route}`

          span.setAttributes({
            'next.route': route,
            'http.route': route,
            'next.span_name': name,
          })
          span.updateName(name)

          // Propagate http.route to the request's root span if it isn't the
          // request span (e.g. a platform-created HTTP span in adapter
          // deployments).
          if (requestRootSpan && requestRootSpan !== span) {
            requestRootSpan.setAttribute('http.route', route)
            requestRootSpan.updateName(name)
          }
        })
      }

      const incrementalCache =
        getRequestMeta(req, 'incrementalCache') ||
        (await routeModule.getIncrementalCache(
          req,
          nextConfig,
          previewProps,
          prerenderManifest,
          isMinimalMode
        ))

      incrementalCache?.resetRequestCache()
      // TODO(as-any): pre-existing cast, not yet reviewed
      // eslint-disable-next-line @next/internal/no-as-any
      ;(globalThis as any).__incrementalCache = incrementalCache

      const doRender = async ({
        span,
        postponed,
        fallbackRouteParams,
        stagedFallbackParams,
        renderOperation,
        allowEmptyStaticShell,
        supportsDynamicResponse:
          supportsDynamicResponseForRender = supportsDynamicResponse,
      }: {
        span?: Span
        allowEmptyStaticShell?: boolean
        supportsDynamicResponse?: boolean

        /**
         * The serialized postponed data includes the Resume Data Cache and,
         * when present, React's postponed state for resuming HTML.
         */
        postponed: string | undefined

        /**
         * The unknown route params for this render.
         */
        fallbackRouteParams: OpaqueFallbackRouteParams | null

        /**
         * Defer access to these params while retaining their request values.
         */
        stagedFallbackParams: OpaqueFallbackRouteParams | null

        renderOperation: AppPageRenderOperation
      }): Promise<ResponseCacheEntry | PrerenderFailure> => {
        let renderHeaders = req.headers
        if (renderOperation === 'prerender') {
          // Prerenders parse a copy without Flight headers. Request-specific
          // renders retain the caller's router state and prefetch stage.
          renderHeaders = { ...renderHeaders }
          stripFlightHeaders(renderHeaders)
        }
        const parsedRequestHeaders: ParsedRequestHeaders = parseRequestHeaders(
          renderHeaders,
          {
            isRoutePPREnabled: isPPREnabled,
            previewModeId: previewProps?.previewModeId,
          }
        )
        const routeMatch: RouteMatch = {
          resolvedPathname,
          couldBeIntercepted: routeModule.pathCouldBeIntercepted(
            resolvedPathname,
            interceptionRoutePatterns
          ),
        }
        const dev: DevRenderContext | undefined = createDevRenderContext(req)
        const context: AppPageRouteHandlerContext = {
          requestUrl: req.url!,
          requestHeaders: req.headers,
          query,
          params,
          page: normalizedSrcPage,
          routeMatch,
          parsedRequestHeaders,
          serverActionRequestMetadata,
          sharedContext: {
            buildId,
            deploymentId,
            clientAssetToken,
          },
          dev,
          fallbackRouteParams,
          stagedFallbackParams,
          renderOpts: {
            App: () => null,
            Document: () => null,
            pageConfig: {},
            ComponentMod,
            Component: interopDefault(ComponentMod),

            params,
            routeModule,
            page: srcPage,
            postponed,
            allowEmptyStaticShell,
            serveStreamingMetadata,
            supportsDynamicResponse:
              renderOperation === 'render' &&
              (typeof postponed === 'string' ||
                supportsDynamicResponseForRender),
            buildManifest,
            nextFontManifest,
            reactLoadableManifest,
            subresourceIntegrityManifest,
            setCacheStatus: routerServerContext?.setCacheStatus,
            setIsrStatus: routerServerContext?.setIsrStatus,
            setReactDebugChannel: routerServerContext?.setReactDebugChannel,
            sendErrorsToBrowser: routerServerContext?.sendErrorsToBrowser,

            dir:
              process.env.NEXT_RUNTIME === 'nodejs'
                ? (require('path') as typeof import('path')).join(
                    /* turbopackIgnore: true */
                    process.cwd(),
                    routeModule.relativeProjectDir
                  )
                : `${process.cwd()}/${routeModule.relativeProjectDir}`,
            isDraftMode,
            botType,
            isOnDemandRevalidate,
            assetPrefix: routeModule.getAssetPrefixForRender(
              routerServerContext,
              nextConfig.assetPrefix
            ),
            nextConfigOutput: nextConfig.output,
            crossOrigin: nextConfig.crossOrigin,
            trailingSlash: nextConfig.trailingSlash,
            images: nextConfig.images,
            previewProps,
            enableTainting: nextConfig.experimental.taint,
            reactMaxHeadersLength: nextConfig.reactMaxHeadersLength,

            multiZoneDraftMode,
            prefetchHints: prefetchHintsManifest,
            // With dynamicParams = false, every parameter is restricted to the
            // paths generated at build time. Advertise this even for allowed
            // URLs. Read the current manifest here because dev updates it as
            // routes compile.
            notFoundParams:
              (routeModule.isDev
                ? getRequestMeta(req, 'devNotFoundParams')
                : undefined) ??
              prerenderManifest.dynamicRoutes[normalizedSrcPage]
                ?.notFoundParams ??
              (prerenderManifest.dynamicRoutes[normalizedSrcPage]?.fallback ===
              false
                ? routeParamNames
                : undefined),
            incrementalCache,
            cacheLifeProfiles: nextConfig.cacheLife,
            staticPageGenerationTimeout: nextConfig.staticPageGenerationTimeout,
            basePath: nextConfig.basePath,
            serverActions: nextConfig.experimental.serverActions,
            logServerFunctions:
              typeof nextConfig.logging === 'object' &&
              Boolean(nextConfig.logging.serverFunctions),

            ...(isDebugStaticShell ||
            isDebugDynamicAccesses ||
            isDebugFallbackShell
              ? {
                  isBuildTimePrerendering: true,
                  isDebugDynamicAccesses: isDebugDynamicAccesses,
                }
              : {}),
            cacheComponents: Boolean(nextConfig.cacheComponents),
            partialPrefetching: nextConfig.partialPrefetching,
            // A fallback shell can only be upgraded to a concrete version if at
            // least one of its fallback params is a `generateStaticParams`
            // candidate (`remainingPrerenderableParams`), and only when Partial
            // Prefetching is enabled (the upgrade itself is gated on it above).
            // This gates whether the per-segment prefetch responses are flagged
            // `isUpgradeableISRFallback`; without an upgrade to wait for, the
            // client should not retry the prefetch.
            isFallbackUpgradeable:
              Boolean(nextConfig.partialPrefetching) &&
              remainingPrerenderableParams.length > 0,
            validationLevel:
              nextConfig.experimental.instantInsights.validationLevel,
            experimental: {
              isRoutePPREnabled: isPPREnabled,
              expireTime: nextConfig.expireTime,
              staleTimes: nextConfig.experimental.staleTimes,
              dynamicOnHover: Boolean(nextConfig.experimental.dynamicOnHover),
              optimisticRouting: Boolean(
                nextConfig.experimental.optimisticRouting
              ),
              parallelRouteMetadata: Boolean(
                nextConfig.experimental.parallelRouteMetadata
              ),
              inlineCss: Boolean(nextConfig.experimental.inlineCss),
              prefetchInlining:
                nextConfig.experimental.prefetchInlining ?? false,
              authInterrupts: Boolean(nextConfig.experimental.authInterrupts),
              reactBrowserBailout: Boolean(
                nextConfig.experimental.reactBrowserBailout
              ),
              serverComponentsHmrCancellation: Boolean(
                nextConfig.experimental.serverComponentsHmrCancellation
              ),
              useCacheTimeout: nextConfig.experimental.useCacheTimeout,
              durableUseCacheEntries: Boolean(
                nextConfig.experimental.durableUseCacheEntries
              ),
              clientTraceMetadata:
                nextConfig.experimental.clientTraceMetadata || [],
              clientParamParsingOrigins:
                nextConfig.experimental.clientParamParsingOrigins,
              maxPostponedStateSizeBytes: parseMaxPostponedStateSize(
                nextConfig.experimental.maxPostponedStateSize
              ),
              disableResumeDataCacheCompression:
                nextConfig.experimental.disableResumeDataCacheCompression ??
                false,
              exposeTestingApi,
              externalBrowserRuntime:
                nextConfig.experimental.externalBrowserRuntime === true,
            },

            waitUntil: ctx.waitUntil,
            onClose: (callback) => {
              if (res.closed) {
                callback()
              } else {
                res.once('close', callback)
              }
            },
            onAfterTaskError: () => {},

            onInstrumentationRequestError: (error, errorContext, silenceLog) =>
              routeModule.onRequestError(
                req,
                error,
                errorContext,
                silenceLog,
                routerServerContext
              ),
            err: getRequestMeta(req, 'invokeError'),
          },
        }

        const result = await invokeRouteModule(span, context, renderOperation)

        // Keep recovery output separate from successful response cache entries.
        if ('error' in result) {
          // TODO(as-any): pre-existing cast, not yet reviewed
          // eslint-disable-next-line @next/internal/no-as-any
          ;(req as any).fetchMetrics = result.result.metadata.fetchMetrics
          return result
        }

        const { metadata } = result

        const {
          cacheControl,
          headers = {},
          // Add any fetch tags that were on the page to the response headers.
          fetchTags: cacheTags,
          fetchMetrics,
        } = metadata

        // Apply the `expireTime` fallback as soon as we have the render's
        // `cacheControl`, so every downstream consumer (the cache stored via
        // `incrementalCache.set`, the response Cache-Control header, the outgoing
        // entry returned to `handleResponse`) sees a finalized `cacheControl`
        // with a populated `expire`. This mirrors the build-time fallback in
        // `build/index.ts` so we don't apply an expire to routes that opt out of
        // revalidation entirely (`revalidate: false`) or that are dynamic
        // (`revalidate: 0`).
        if (
          cacheControl &&
          cacheControl.revalidate !== false &&
          cacheControl.revalidate > 0 &&
          cacheControl.expire === undefined
        ) {
          cacheControl.expire = nextConfig.expireTime
        }

        if (cacheTags) {
          headers[NEXT_CACHE_TAGS_HEADER] = cacheTags
        }

        // Pull any fetch metrics from the render onto the request.
        // TODO(as-any): pre-existing cast, not yet reviewed
        // eslint-disable-next-line @next/internal/no-as-any
        ;(req as any).fetchMetrics = fetchMetrics

        // we don't throw static to dynamic errors in dev as isSSG
        // is a best guess in dev since we don't have the prerender pass
        // to know whether the path is actually static or not
        if (
          isSSG &&
          cacheControl?.revalidate === 0 &&
          !routeModule.isDev &&
          !isPPREnabled
        ) {
          const staticBailoutInfo = metadata.staticBailoutInfo

          const err = new Error(
            `Page changed from static to dynamic at runtime ${resolvedPathname}${
              staticBailoutInfo?.description
                ? `, reason: ${staticBailoutInfo.description}`
                : ``
            }` +
              `\nsee more here https://nextjs.org/docs/messages/app-static-to-dynamic-error`
          )

          if (staticBailoutInfo?.stack) {
            const stack = staticBailoutInfo.stack
            err.stack = err.message + stack.substring(stack.indexOf('\n'))
          }

          throw err
        }

        return {
          value: {
            kind: CachedRouteKind.APP_PAGE,
            html: result,
            headers,
            rscData: metadata.flightData,
            postponed: metadata.postponed,
            status: metadata.statusCode,
            segmentData: metadata.segmentData,
          } satisfies CachedAppPageValue,
          cacheControl,
        } satisfies ResponseCacheEntry
      }

      let isDynamicRSCResponse = isDynamicRSCRequest

      const responseGenerator: ResponseGenerator = async ({
        hasResolved,
        previousCacheEntry: previousIncrementalCacheEntry,
        isRevalidating,
        span,
        forceStaticRender = false,
      }) => {
        const isProduction = routeModule.isDev === false
        const didRespond = hasResolved || res.writableEnded

        const reportRevalidationError = (error: unknown) =>
          routeModule.onRequestError(
            req,
            error,
            {
              routerKind: 'App Router',
              routePath: srcPage,
              routeType: 'render',
              revalidateReason: getRevalidateReason({
                isStaticGeneration: isSSG,
                isOnDemandRevalidate,
              }),
            },
            false,
            routerServerContext
          )

        try {
          // skip on-demand revalidate if cache is not present and
          // revalidate-if-generated is set
          if (
            !isMinimalMode &&
            isOnDemandRevalidate &&
            revalidateOnlyGenerated &&
            !previousIncrementalCacheEntry
          ) {
            if (routerServerContext?.render404) {
              await routerServerContext.render404(req, res)
            } else {
              res.statusCode = 404
              res.end('This page could not be found')
            }
            return null
          }

          let fallbackMode: FallbackMode | undefined

          if (prerenderInfo) {
            fallbackMode = parseFallbackField(prerenderInfo.fallback)
          }

          // A closed matcher rejects new paths, not regeneration of paths that
          // were produced by the build. Their cache entries can be invalidated
          // or evicted without removing the path from the build manifest.
          if (fallbackMode === FallbackMode.NOT_FOUND && isPrerendered) {
            fallbackMode = FallbackMode.BLOCKING_STATIC_RENDER
          }

          if (
            nextConfig.partialPrefetching &&
            prerenderInfo?.fallback === null &&
            // TODO(ensure-static): express this in a cleaner way
            !isEnsureStaticPage &&
            !prerenderInfo.isExplicitlyBlocking &&
            !hasOmittedConcreteFallbackParam &&
            !hasUnresolvedRootFallbackParams &&
            remainingPrerenderableParams.length > 0
          ) {
            // Generic source shells without unresolved root params don't have a
            // concrete fallback file of their own, so they're marked as blocking.
            // When we can complete the shell into a more specific
            // prerendered shell for this request, treat it like a prerender
            // fallback so we can serve that shell instead of blocking on the full
            // route. Root-param shells stay blocking, since unknown root branches
            // should not inherit a shell from another generated branch.
            fallbackMode = FallbackMode.PRERENDER
          }

          // When serving a request that requires blocking metadata, we want to
          // use a blocking render instead of the prerendered fallback. Without
          // PPR, preserve the existing behavior for built-in bots.
          if (
            fallbackMode === FallbackMode.PRERENDER &&
            (isPPREnabled ? !serveStreamingMetadata : Boolean(botType))
          ) {
            fallbackMode = FallbackMode.BLOCKING_STATIC_RENDER
          }

          if (previousIncrementalCacheEntry?.isStale === -1) {
            isOnDemandRevalidate = true
          }

          // On-demand revalidation blocks for admitted paths. Cache contents
          // must not make an otherwise closed path eligible for generation.
          if (isOnDemandRevalidate && fallbackMode !== FallbackMode.NOT_FOUND) {
            fallbackMode = FallbackMode.BLOCKING_STATIC_RENDER
          }

          if (
            !isMinimalMode &&
            // Ordinary dev requests always use the request-specific render
            // below. Only production, forced background work, and explicit
            // shell debugging may enter fallback prerender handling.
            (isProduction || forceStaticRender || isDebugPrerender) &&
            fallbackMode !== FallbackMode.BLOCKING_STATIC_RENDER &&
            staticPathKey &&
            !didRespond &&
            !isDraftMode &&
            pageIsDynamic &&
            (isProduction || !isPrerendered)
          ) {
            // Documents and static prefetches can use the generic shell.
            // Navigations and runtime prefetches need a response that resolves
            // the data required at their request stage.
            if (isPPREnabled && (!isRSCRequest || isStaticPrefetchRequest)) {
              const cacheKey =
                isProduction && typeof prerenderInfo?.fallback === 'string'
                  ? prerenderInfo.fallback
                  : normalizedSrcPage

              let fallbackRouteParams: OpaqueFallbackRouteParams | null
              if (isProduction) {
                // In production, rely on the prerender manifest's fallback
                // entry — the authoritative set computed at build time by
                // `buildAppStaticPaths`.
                if (prerenderInfo?.fallbackRouteParams) {
                  fallbackRouteParams = createOpaqueFallbackRouteParams(
                    prerenderInfo.fallbackRouteParams
                  )
                } else if (isDebugFallbackShell) {
                  fallbackRouteParams = getFallbackRouteParams(
                    normalizedSrcPage,
                    routeModule
                  )
                } else {
                  fallbackRouteParams = null
                }
              } else {
                // Dev selects the source for static-shell debug renders from
                // the per-URL `getStaticPaths` result. The dev prerender
                // manifest does not contain these ad-hoc paths. `base-server`
                // passes the source's fallback params in request metadata.
                // These renders need the source set, not the completed target's
                // potentially smaller `stagedFallbackParams`.
                if (isDebugFallbackShell) {
                  fallbackRouteParams = getFallbackRouteParams(
                    normalizedSrcPage,
                    routeModule
                  )
                } else if (isDebugStaticShell) {
                  fallbackRouteParams =
                    getRequestMeta(req, 'fallbackRouteParams') ?? null
                } else {
                  fallbackRouteParams = null
                }
              }

              // We use the response cache here to handle the revalidation and
              // management of the fallback shell.
              const fallbackResponse = await routeModule.handleResponse({
                cacheKey,
                req,
                nextConfig,
                routeKind: RouteKind.APP_PAGE,
                isFallback: true,
                previewProps,
                prerenderManifest,
                isRoutePPREnabled: isPPREnabled,
                responseGenerator: async () =>
                  doRender({
                    span,
                    // We pass `undefined` as rendering a fallback isn't resumed
                    // here.
                    postponed: undefined,
                    // Always serve the shell that matched this request
                    // immediately. If there are still prerenderable params left,
                    // the background path below will complete the shell into a
                    // more specific cache entry for later requests.
                    fallbackRouteParams,
                    // Debug rendering stages the selected source shell.
                    stagedFallbackParams: isDebugStaticShell
                      ? fallbackRouteParams
                      : incomingStagedFallbackParams,
                    renderOperation: 'prerender',
                    allowEmptyStaticShell: isInstantNavigationTest || undefined,
                  }),
                waitUntil: ctx.waitUntil,
                isMinimalMode,
              })

              if (fallbackResponse === null || 'error' in fallbackResponse) {
                return fallbackResponse
              }

              // Otherwise, if we did get a fallback response, we should return it.
              if (fallbackResponse) {
                if (
                  isPPREnabled &&
                  // Upgrading a fallback shell into a more specific ISR entry is
                  // only done when Partial Prefetching is enabled, mirroring the
                  // `partialFallback` flag the adapter emits for deployments.
                  nextConfig.partialPrefetching &&
                  // Match the build-time contract: only fallback shells that can
                  // still be completed with prerenderable params should upgrade.
                  remainingPrerenderableParams.length > 0 &&
                  ssgCacheKey &&
                  incrementalCache &&
                  !isOnDemandRevalidate &&
                  !isDebugFallbackShell &&
                  // The testing API relies on deterministic shell behavior, so
                  // don't upgrade fallback shells in the background when it's
                  // exposed.
                  !exposeTestingApi &&
                  // Instant Navigation Testing API requests intentionally keep
                  // the route in shell mode; don't upgrade these in background.
                  !isInstantNavigationTest
                ) {
                  scheduleOnNextTick(async () => {
                    const responseCache = routeModule.getResponseCache(req)

                    try {
                      // Only the params that were just specialized should be
                      // removed from the fallback render. Any remaining fallback
                      // params stay deferred so the revalidated result is a more
                      // specific shell (e.g. `/prefix/c/[two]`), not a fully
                      // concrete route (`/prefix/c/foo`).
                      const result = await responseCache.revalidate(
                        ssgCacheKey,
                        incrementalCache,
                        isPPREnabled,
                        false,
                        (c) => {
                          return doRender({
                            span: c.span,
                            postponed: undefined,
                            fallbackRouteParams:
                              remainingFallbackRouteParams.length > 0
                                ? createOpaqueFallbackRouteParams(
                                    remainingFallbackRouteParams
                                  )
                                : null,
                            stagedFallbackParams: incomingStagedFallbackParams,
                            renderOperation: 'prerender',
                          })
                        },
                        // We don't have a prior entry for this param-specific shell.
                        null,
                        hasResolved,
                        { waitUntil: ctx.waitUntil }
                      )
                      if (result !== null && 'error' in result) {
                        throw result.error
                      }
                    } catch (err) {
                      console.error(
                        'Error revalidating the page in the background',
                        err
                      )
                    }
                  })
                }

                // The outer cache must not store this generic shell for the
                // concrete URL. isFallback identifies the shell for concurrent
                // navigations and runtime prefetches, even when its HTML is
                // complete.
                return {
                  ...fallbackResponse,
                  cacheControl: undefined,
                  isFallback: true,
                }
              }
            }
          }

          // Request-specific renders reuse the supplied postponed state.
          // Revalidation prerenders produce new state instead.
          let postponed =
            !isOnDemandRevalidate && !isRevalidating && minimalPostponed
              ? minimalPostponed
              : undefined
          let hasFullyStaticCacheEntry = false

          if (
            !isMinimalMode &&
            // Dynamic RSC and Server Action requests reuse the RDC from cached
            // postponed state to keep cached values consistent with the
            // prerender. Draft mode requests render fresh values without this
            // published RDC.
            isPPREnabled &&
            !isDraftMode &&
            process.env.NEXT_RUNTIME !== 'edge' &&
            incrementalCache &&
            // Include both dynamic RSC requests (navigations) and server actions
            (isDynamicRSCRequest || isPossibleServerAction) &&
            // We don't typically trigger an on-demand revalidation for dynamic RSC
            // requests, as we're typically revalidating the page in the background
            // instead. However, if the cache entry is stale, we should trigger a
            // background revalidation on dynamic RSC requests. This prevents us
            // from entering an infinite loop of revalidations.
            !forceStaticRender
          ) {
            const incrementalCacheKey = shellCacheKey ?? resolvedPathname
            let incrementalCacheEntry = await incrementalCache.get(
              incrementalCacheKey,
              {
                kind: IncrementalCacheKind.APP_PAGE,
                route: routeModule.cacheOwner,
                isRoutePPREnabled: true,
                isFallback: false,
              }
            )

            // Only `next start` reads these prerender manifest fields. Builds
            // for an adapter with the `minimalModeOnly` capability omit them.
            const rscPrerenderCompleteness = getRscPrerenderCompleteness(
              prerenderManifestEntry
            )
            const shouldBlockOnPrerender =
              rscPrerenderCompleteness === 'complete' ||
              isEnsureStaticPage ||
              prerenderManifestEntry?.compute === 'blocking'

            // The blocking policy applies when cached output is missing or
            // expired. The response cache coalesces concurrent prerenders for
            // this key.
            if (
              (incrementalCacheEntry === null ||
                incrementalCacheEntry.isStale === -1) &&
              canRenderDynamicRSCForPPRRoute &&
              shouldBlockOnPrerender
            ) {
              const result = await routeModule
                .getResponseCache(req)
                .revalidate(
                  incrementalCacheKey,
                  incrementalCache,
                  isPPREnabled,
                  false,
                  (c) => responseGenerator({ ...c, forceStaticRender: true }),
                  null,
                  hasResolved,
                  { waitUntil: ctx.waitUntil }
                )
              if (result !== null && 'error' in result) {
                return result
              }
              incrementalCacheEntry = result
            }

            // If the cache entry is found, we should use the postponed data from
            // the cache.
            if (
              incrementalCacheEntry &&
              incrementalCacheEntry.value &&
              incrementalCacheEntry.value.kind === CachedRouteKind.APP_PAGE
            ) {
              // A dynamic RSC render can reuse the Resume Data Cache in this
              // postponed data.
              postponed = incrementalCacheEntry.value.postponed
              hasFullyStaticCacheEntry = postponed === undefined

              // Serve the stored RSC payload of a fresh, fully static entry for
              // navigations and runtime prefetches.
              if (
                hasFullyStaticCacheEntry &&
                !incrementalCacheEntry.isFallback &&
                incrementalCacheEntry.value.rscData !== undefined &&
                !incrementalCacheEntry.isStale &&
                isSSG &&
                !routeModule.isDev &&
                method === 'GET' &&
                !isOnDemandRevalidate &&
                !isDebugPrerender &&
                // A shared shell entry can be fully static and still contain
                // placeholder values for its unresolved params in the router
                // tree.
                (shellCacheKey === null ||
                  remainingFallbackRouteParams.length === 0)
              ) {
                isDynamicRSCResponse = false
                return toResponseCacheEntry(incrementalCacheEntry)
              }
            }

            // Regenerate stale entries without blocking this request.
            const hasStalePrerender =
              incrementalCacheEntry?.value?.kind === CachedRouteKind.APP_PAGE &&
              (incrementalCacheEntry.isStale === -1 ||
                incrementalCacheEntry.isStale === true)

            // An `empty` build output may still require dynamic RSC after a
            // cache fill. Render this request independently while a background
            // prerender fills the shared cache. Complete outputs and explicit
            // blocking policies use the awaited prerender above. Unclassified
            // outputs keep the existing cache miss behavior.
            const shouldPrerenderMissInBackground =
              incrementalCacheEntry === null &&
              canRenderDynamicRSCForPPRRoute &&
              rscPrerenderCompleteness === 'empty' &&
              !shouldBlockOnPrerender

            // Subsequent requests can use the new prerender. Dynamic RSC
            // renders do not populate this shared cache.
            if (hasStalePrerender || shouldPrerenderMissInBackground) {
              // Schedule the prerender after this request's render can start.
              scheduleOnNextTick(async () => {
                const responseCache = routeModule.getResponseCache(req)

                try {
                  const result = await responseCache.revalidate(
                    incrementalCacheKey,
                    incrementalCache,
                    isPPREnabled,
                    false,
                    (c) =>
                      responseGenerator({
                        ...c,
                        // Prerender even though the request supports dynamic
                        // rendering.
                        forceStaticRender: true,
                      }),
                    // responseGenerator treats isStale === -1 as on-demand
                    // revalidation. Pass null so background work does not
                    // change this request's revalidation mode.
                    null,
                    hasResolved,
                    { waitUntil: ctx.waitUntil }
                  )
                  if (result !== null && 'error' in result) {
                    throw result.error
                  }
                } catch (err) {
                  console.error(
                    'Error revalidating the page in the background',
                    err
                  )
                }
              })
            }
          }

          // When we're in minimal mode, if we're trying to debug the static shell,
          // return an empty App Page response instead of resuming the dynamic
          // render. The static shell has already been streamed by the platform.
          if (
            (isDebugStaticShell || isDebugDynamicAccesses) &&
            typeof postponed !== 'undefined'
          ) {
            return {
              cacheControl: { revalidate: 1, expire: undefined },
              value: {
                kind: CachedRouteKind.APP_PAGE,
                html: RenderResult.fromStatic(
                  '',
                  isRSCRequest
                    ? RSC_CONTENT_TYPE_HEADER
                    : HTML_CONTENT_TYPE_HEADER
                ),
                rscData: undefined,
                postponed,
                segmentData: undefined,
                headers: undefined,
                status: undefined,
              } satisfies CachedAppPageValue,
            }
          }

          const placeholderFallbackRouteParams =
            // In minimal mode, the platform injects dynamic placeholder values
            // (e.g. "[slug]") for the params it leaves unresolved, so defer
            // only that subset instead of forcing all fallback params to
            // suspend. With `next start`, a placeholder-shaped segment in the
            // URL is an ordinary concrete value, and every never-prerenderable
            // param defers below.
            isMinimalMode &&
            !routeModule.isDev &&
            pageIsDynamic &&
            prerenderInfo?.fallbackRouteParams
              ? getPlaceholderFallbackRouteParams(
                  params as
                    | Record<string, undefined | string | string[]>
                    | undefined,
                  prerenderInfo.fallbackRouteParams
                )
              : null

          const fallbackRouteParamsForRender =
            placeholderFallbackRouteParams &&
            placeholderFallbackRouteParams.length > 0
              ? placeholderFallbackRouteParams
              : prerenderInfo?.fallbackRouteParams

          const hasPlaceholderFallbackRouteParams =
            placeholderFallbackRouteParams != null &&
            placeholderFallbackRouteParams.length > 0

          // When route-module.ts resolved partial nxtP* params during
          // background revalidation, filter fallbackRouteParams to only the
          // params that are still unresolved. This lets doRender produce an
          // intermediate PPR shell that suspends only for those params.
          let effectiveFallbackRouteParams: FallbackRouteParam[] | null = null
          if (
            nextConfig.cacheComponents &&
            prerenderInfo?.fallbackRouteParams
          ) {
            const resolvedKeys = getRequestMeta(req, 'resolvedRouteParamKeys')
            if (resolvedKeys && resolvedKeys.size > 0) {
              effectiveFallbackRouteParams =
                prerenderInfo.fallbackRouteParams.filter(
                  (param) => !resolvedKeys.has(param.paramName)
                )
            }
          }

          const fallbackRouteParams =
            // In production or when debugging the static shell for a
            // non-prerendered URL, use the prerender manifest's fallback route
            // params which correctly identifies which params are unknown.
            ((isProduction && getRequestMeta(req, 'renderFallbackShell')) ||
              hasPlaceholderFallbackRouteParams ||
              (isDebugStaticShell && !isPrerendered)) &&
            fallbackRouteParamsForRender
              ? createOpaqueFallbackRouteParams(fallbackRouteParamsForRender)
              : // For intermediate shells where some params are resolved and
                // others still have placeholders, use the filtered subset so the
                // prerender suspends only for the unresolved params.
                effectiveFallbackRouteParams &&
                  effectiveFallbackRouteParams.length > 0 &&
                  effectiveFallbackRouteParams.length <
                    (prerenderInfo?.fallbackRouteParams?.length ?? 0)
                ? createOpaqueFallbackRouteParams(effectiveFallbackRouteParams)
                : // This render defers the params left unresolved in its key.
                  // The render must not store their concrete values in the
                  // shared entry. Per-request resumes resolve those params
                  // instead. Blocking renders and RSC-triggered revalidations
                  // both need this restriction.
                  //
                  // The serving modes obtain the unresolved params differently:
                  // - `next start` defers them in this branch.
                  // - Minimal mode uses the platform's placeholders above.
                  // The platform strips never-prerenderable param values before
                  // calling the origin.
                  !isMinimalMode &&
                    (usesShellCacheKey ||
                      (forceStaticRender && shellCacheKey !== null)) &&
                    remainingFallbackRouteParams.length > 0
                  ? createOpaqueFallbackRouteParams(
                      remainingFallbackRouteParams
                    )
                  : isDebugFallbackShell
                    ? getFallbackRouteParams(normalizedSrcPage, routeModule)
                    : null

          // Staging defers params without replacing their values with opaque
          // placeholders. A resumed render reads the selected artifact's mask
          // from its postponed state.
          let stagedFallbackParams = incomingStagedFallbackParams
          if (
            (isProduction || isDebugStaticShell) &&
            nextConfig.cacheComponents
          ) {
            if (hasPlaceholderFallbackRouteParams) {
              stagedFallbackParams = createOpaqueFallbackRouteParams(
                placeholderFallbackRouteParams
              )
            } else if (isDebugStaticShell) {
              stagedFallbackParams = fallbackRouteParams
            } else if (hasFullyStaticCacheEntry || isPrerendered) {
              stagedFallbackParams = null
            } else if (postponed && prerenderInfo?.fallbackRouteParams) {
              // App-render uses this source-shell set only when the supplied
              // state does not record its own fallback params.
              stagedFallbackParams = createOpaqueFallbackRouteParams(
                prerenderInfo.fallbackRouteParams
              )
            } else if (prerenderInfo) {
              stagedFallbackParams = getStagedFallbackParams(prerenderInfo)
            } else {
              stagedFallbackParams = null
            }
          }

          // Forced static and debug renders are prerenders even when the
          // surrounding request otherwise supports dynamic rendering.
          const isRequestSpecificRender =
            !forceStaticRender &&
            !isDebugPrerender &&
            (supportsDynamicResponse || isPossibleServerAction)

          // Perform the render.
          const result = await doRender({
            span,
            postponed,
            fallbackRouteParams,
            stagedFallbackParams,
            renderOperation: isRequestSpecificRender ? 'render' : 'prerender',
            allowEmptyStaticShell: isInstantNavigationTest || undefined,
          })

          // The response cache already served the stale entry, so response
          // delivery cannot report this background failure.
          if ('error' in result && hasResolved) {
            await reportRevalidationError(result.error)
          }
          return result
        } catch (err) {
          // The foreground handler reports errors while it awaits a response.
          // Report here only after the cache has resolved that response.
          if (hasResolved) {
            await reportRevalidationError(err)
          }
          throw err
        }
      }

      const invokeOnCacheEntry = (cacheEntry: ResponseCacheEntry) => {
        // Prefer onCacheEntryV2 for PPR entries so the callback can receive
        // postponed state for both document and RSC requests.
        const onCacheEntry = isPPREnabled
          ? (getRequestMeta(req, 'onCacheEntryV2') ??
            getRequestMeta(req, 'onCacheEntry'))
          : getRequestMeta(req, 'onCacheEntry')
        if (!onCacheEntry) {
          return false
        }

        const rawCacheEntryUrl = getRequestMeta(req, 'initURL') ?? req.url
        const cacheEntryUrl = rawCacheEntryUrl
          ? (parseUrl(rawCacheEntryUrl)?.pathname ?? rawCacheEntryUrl)
          : undefined

        const value = cacheEntry.value
        if (
          isRSCRequest &&
          value?.kind === CachedRouteKind.APP_PAGE &&
          value.headers?.[NEXT_PRELUDE_METADATA_HEADER] !== undefined
        ) {
          // Exclude the HTML metadata marker from RSC cache capture. Matching
          // bots would otherwise bypass cached RSC responses. Clone the entry
          // so the shared HTML cache entry retains its marker.
          const headers = { ...value.headers }
          delete headers[NEXT_PRELUDE_METADATA_HEADER]
          cacheEntry = { ...cacheEntry, value: { ...value, headers } }
        }

        return onCacheEntry(cacheEntry, { url: cacheEntryUrl })
      }

      const resumeRender = (
        body: RenderResult,
        postponed: string | undefined,
        span?: Span
      ) => {
        // Attach the continuation before rendering so the prelude can start
        // streaming immediately.
        const transformer = new TransformStream<Uint8Array, Uint8Array>()
        body.push(transformer.readable)

        // Supply fallback params when the saved state does not record them.
        // App-render uses the saved state's own set when present.
        const stagedFallbackParams =
          nextConfig.cacheComponents && prerenderInfo?.fallbackRouteParams
            ? createOpaqueFallbackRouteParams(prerenderInfo.fallbackRouteParams)
            : incomingStagedFallbackParams

        // Start the resume without awaiting it. The response consumes the
        // continuation stream attached above.
        doRender({
          span,
          postponed,
          // The resume retains concrete param values; staging only defers
          // access.
          fallbackRouteParams: null,
          stagedFallbackParams,
          renderOperation: 'render',
        })
          .then(async (result) => {
            if (!result) {
              throw new Error('Invariant: expected a result to be returned')
            }

            if ('error' in result) {
              throw result.error
            }

            if (result.value?.kind !== CachedRouteKind.APP_PAGE) {
              throw new Error(
                `Invariant: expected a page response, got ${result.value?.kind}`
              )
            }

            // Pipe the resume result to the transformer.
            await result.value.html.pipeTo(transformer.writable)
          })
          .catch((err) => {
            // An error occurred during piping or preparing the render, abort
            // the transformers writer so we can terminate the stream.
            transformer.writable.abort(err).catch((e) => {
              console.error("couldn't abort transformer", e)
            })
          })
      }

      const handleResponse = async (span?: Span): Promise<null | void> => {
        // Development evaluates the configured policy without emitting its
        // production matchers. Use that outcome at the same admission boundary.
        const devParamMatchingRejected =
          routeModule.isDev &&
          !isDebugPrerender &&
          getRequestMeta(req, 'devParamMatchingRejected')

        // Decide whether this URL is allowed before consulting ISR. An exact
        // build path remains valid even when its cached result is missing, and
        // the most specific matched route controls whether other paths may be
        // generated. Neither a cache hit nor revalidation changes that decision.
        // Server Actions may be forwarded to a worker's route pattern rather
        // than a concrete URL. That invokes the action, not a page navigation.
        if (
          !isMinimalMode &&
          !isDraftMode &&
          !isPossibleServerAction &&
          pageIsDynamic &&
          (devParamMatchingRejected ||
            (prerenderInfo?.fallback === false && !isPrerendered))
        ) {
          if (nextConfig.adapterPath) {
            return await render404()
          }
          throw new NoFallbackError()
        }

        let cacheEntry = await routeModule.handleResponse({
          cacheKey: ssgCacheKey,
          responseGenerator: (c) =>
            responseGenerator({
              span,
              ...c,
            }),
          routeKind: RouteKind.APP_PAGE,
          isOnDemandRevalidate,
          isRoutePPREnabled: isPPREnabled,
          req,
          nextConfig,
          previewProps,
          prerenderManifest,
          waitUntil: ctx.waitUntil,
          isMinimalMode,
        })

        // Render dynamic RSC when the shared cache result cannot serve this
        // request. Keep this render outside the response cache so concurrent
        // callers use their own cookies and router state.
        if (
          canRenderDynamicRSCForPPRRoute &&
          !isDynamicRSCResponse &&
          cacheEntry !== null &&
          !('error' in cacheEntry) &&
          cacheEntry.value?.kind === CachedRouteKind.APP_PAGE
        ) {
          const cachedData = cacheEntry.value
          const isPartialPrerender = typeof cachedData.postponed === 'string'
          const hasRSCResponse =
            cachedData.rscData !== undefined ||
            cachedData.html.contentType === RSC_CONTENT_TYPE_HEADER

          if (cacheEntry.isFallback || isPartialPrerender || !hasRSCResponse) {
            cacheEntry = await doRender({
              span,
              postponed: cachedData.postponed,
              fallbackRouteParams: null,
              stagedFallbackParams: null,
              renderOperation: 'render',
              supportsDynamicResponse: true,
            })
            isDynamicRSCResponse = true
          }
        }

        if (cacheEntry !== null && 'error' in cacheEntry) {
          if (res.headersSent || res.writableEnded) {
            // The outer catch reports the error when we cannot send recovery.
            throw cacheEntry.error
          }

          // Returned failures bypass the outer catch's error reporting. Do not
          // await async reporting before sending the error response.
          const reportPrerenderError = () => {
            const errorReporting = routeModule
              .onRequestError(
                req,
                cacheEntry.error,
                {
                  routerKind: 'App Router',
                  routePath: srcPage,
                  routeType: 'render',
                  revalidateReason: getRevalidateReason({
                    isStaticGeneration: isSSG,
                    isOnDemandRevalidate,
                  }),
                },
                false,
                routerServerContext
              )
              .catch((err) => {
                console.error(err)
              })
            ctx.waitUntil?.(errorReporting)
          }

          const { result } = cacheEntry
          for (const [name, value] of Object.entries(
            result.metadata.headers ?? {}
          )) {
            if (value !== undefined) {
              res.appendHeader(
                name,
                typeof value === 'number' ? value.toString() : value
              )
            }
          }

          // Each request needs the failure status, including callers that
          // reused another request's render through the response cache.
          res.statusCode = 500
          span?.setAttributes({
            'http.status_code': 500,
            'next.rsc': isRSCRequest,
            'error.type': '500',
          })
          span?.setStatus({ code: SpanStatusCode.ERROR })
          res.removeHeader('x-nextjs-cache')
          res.setHeader(
            'Cache-Control',
            'private, no-cache, no-store, max-age=0, must-revalidate'
          )

          let response = result
          if (isRSCRequest) {
            // The router discards failed prefetches and falls back to a
            // document load when navigation receives a failed Flight response.
            response = RenderResult.fromStatic('', RSC_CONTENT_TYPE_HEADER)
          } else if (typeof result.metadata.postponed === 'string') {
            // The platform needs the postponed state to resume with the actual
            // request. This value is only for delivery; the response cache
            // retains the failure and never persists it as ISR output.
            //
            // The callback writes to res without applying value.status. Its
            // status and metadata headers must be set first.
            if (
              await invokeOnCacheEntry({
                value: {
                  kind: CachedRouteKind.APP_PAGE,
                  html: result,
                  rscData: result.metadata.flightData,
                  postponed: result.metadata.postponed,
                  status: 500,
                  headers: undefined,
                  segmentData: undefined,
                },
                cacheControl: { revalidate: 0, expire: undefined },
              })
            ) {
              reportPrerenderError()
              return null
            }

            if (isMinimalMode) {
              // A prerender invocation may have filtered request headers, so
              // only the platform can resume with the original request.
              //
              // Let the outer catch report this error once.
              throw cacheEntry.error
            }

            // Each request owns its continuation. The buffered prelude and
            // postponed state can be shared by the response cache.
            response = RenderResult.fromStatic(
              result.toUnchunkedString(),
              HTML_CONTENT_TYPE_HEADER
            )
            resumeRender(response, result.metadata.postponed, span)
          }

          reportPrerenderError()
          return sendRenderResult({
            req,
            res,
            result: response,
            generateEtags: false,
            poweredByHeader: nextConfig.poweredByHeader,
            cacheControl: undefined,
          })
        }

        if (isDraftMode) {
          res.setHeader(
            'Cache-Control',
            'private, no-cache, no-store, max-age=0, must-revalidate'
          )
        }

        // Documents and RSC payloads must not be stored in development.
        // Browsers reuse a stored response for a history navigation without
        // revalidating it, so a back navigation would restore a page from
        // before the latest edit. Static assets never reach this code. They
        // keep a revalidatable `Cache-Control`, so the browser caches them
        // between page loads.
        if (routeModule.isDev) {
          res.setHeader('Cache-Control', 'no-store')
        }

        if (!cacheEntry) {
          if (ssgCacheKey) {
            // A cache entry might not be generated if a response is written
            // in `getInitialProps` or `getServerSideProps`, but those shouldn't
            // have a cache key. If we do have a cache key but we don't end up
            // with a cache entry, then either Next.js or the application has a
            // bug that needs fixing.
            throw new Error('invariant: cache entry required but not generated')
          }
          return null
        }

        if (cacheEntry.value?.kind !== CachedRouteKind.APP_PAGE) {
          throw new Error(
            `Invariant app-page handler received invalid cache entry ${cacheEntry.value?.kind}`
          )
        }

        const didPostpone = typeof cacheEntry.value.postponed === 'string'

        // A static shell with postponed parts doesn't include the Turbopack
        // bootstrap: the resume emits it with the request's CSP nonce. When
        // such a shell is served without a resume, it has to be added.
        const pushTurbopackBootstrap = (result: RenderResult) => {
          if (!didPostpone) return
          const bootstrapScript = createTurbopackBootstrapStreamForPage(
            buildManifest,
            srcPage,
            getScriptNonceFromHeaders(req.headers),
            nextConfig.experimental.externalBrowserRuntime === true
          )
          if (bootstrapScript) result.push(bootstrapScript)
        }

        // Set the build ID header for RSC navigation and Server Action responses when deploymentId
        // is configured. This corresponds with maybeAppendBuildIdToRSCPayload in app-render.tsx which
        // omits the build ID from the RSC payload when deploymentId is set (relying on this header
        // instead), so without it the client can't detect that the response came from a different
        // deployment.
        // Don't set it on Server Action redirect responses. Their RSC payload is the pre-fetched
        // redirect target, which may be served by a different deployment (e.g. another zone), and
        // createRedirectRenderResult in action-handler.ts already copied the target's own header.
        // A target without deploymentId sends no header and carries its build ID in the payload
        // instead, which the client falls back to, so stamping this deployment's ID would hide the
        // mismatch.
        // For static prerenders served from CDN, routes-manifest.json adds a header.
        if (
          deploymentId &&
          (isPossibleServerAction
            ? !res.getHeader('x-action-redirect')
            : isRSCRequest)
        ) {
          res.setHeader(NEXT_NAV_DEPLOYMENT_ID_HEADER, deploymentId)
        }

        if (
          isSSG &&
          // If we served a static response, we should set the cache headers
          // regardless of whether it was a prefetch or navigation request.
          !isDynamicRSCResponse &&
          (!didPostpone || isStaticPrefetchRequest)
        ) {
          if (!isMinimalMode) {
            // set x-nextjs-cache header to match the header
            // we set for the image-optimizer
            res.setHeader(
              'x-nextjs-cache',
              isOnDemandRevalidate
                ? 'REVALIDATED'
                : cacheEntry.isMiss
                  ? 'MISS'
                  : cacheEntry.isStale
                    ? 'STALE'
                    : 'HIT'
            )
          }
          // Set a header used by the client router to signal the response is static
          // and should respect the `static` cache staleTime value.
          res.setHeader(NEXT_IS_PRERENDER_HEADER, '1')
        }
        const { value: cachedData } = cacheEntry

        // Coerce the cache control parameter from the render.
        let cacheControl: CacheControl | undefined

        // If this is a resume request in minimal mode it is streamed with dynamic
        // content and should not be cached.
        if (hasPostponedState) {
          cacheControl = { revalidate: 0, expire: undefined }
        }

        // Dynamic RSC responses contain request-time content.
        else if (isDynamicRSCResponse) {
          cacheControl = { revalidate: 0, expire: undefined }
        } else if (!routeModule.isDev) {
          // If this is a preview mode request, we shouldn't cache it
          if (isDraftMode) {
            cacheControl = { revalidate: 0, expire: undefined }
          }

          // If this isn't SSG, then we should set change the header only if it is
          // not set already.
          else if (!isSSG) {
            if (!res.getHeader('Cache-Control')) {
              cacheControl = { revalidate: 0, expire: undefined }
            }
          } else if (cacheEntry.cacheControl) {
            // If the cache entry has a cache control with a revalidate value that's
            // a number, use it.
            if (typeof cacheEntry.cacheControl.revalidate === 'number') {
              if (cacheEntry.cacheControl.revalidate < 1) {
                throw new Error(
                  `Invalid revalidate configuration provided: ${cacheEntry.cacheControl.revalidate} < 1`
                )
              }

              cacheControl = {
                revalidate: cacheEntry.cacheControl.revalidate,
                expire: cacheEntry.cacheControl.expire,
              }
            }
            // Otherwise if the revalidate value is false, then we should use the
            // cache time of one year.
            else {
              cacheControl = {
                revalidate: CACHE_ONE_YEAR_SECONDS,
                expire: undefined,
              }
            }
          }
        }

        cacheEntry.cacheControl = cacheControl

        if (
          typeof segmentPrefetchHeader === 'string' &&
          cachedData?.kind === CachedRouteKind.APP_PAGE &&
          cachedData.segmentData
        ) {
          // This is a prefetch request issued by the client Segment Cache. These
          // should never reach the application layer (lambda). We should either
          // respond from the cache (HIT) or respond with 404 (MISS).

          // Set a header to indicate that PPR is enabled for this route. This
          // lets the client distinguish between a regular cache miss and a cache
          // miss due to PPR being disabled. In other contexts this header is used
          // to indicate that the response contains dynamic data, but here we're
          // only using it to indicate that the feature is enabled — the segment
          // response itself contains whether the data is dynamic.
          res.setHeader(NEXT_DID_POSTPONE_HEADER, '2')

          // Add the cache tags header to the response if it exists and we're in
          // minimal mode while rendering a static page.
          const tags = cachedData.headers?.[NEXT_CACHE_TAGS_HEADER]
          if (isMinimalMode && isSSG && tags && typeof tags === 'string') {
            res.setHeader(NEXT_CACHE_TAGS_HEADER, tags)
          }

          const matchedSegment = cachedData.segmentData.get(
            segmentPrefetchHeader
          )
          if (matchedSegment !== undefined) {
            // Cache hit
            return sendRenderResult({
              req,
              res,
              generateEtags: nextConfig.generateEtags,
              poweredByHeader: nextConfig.poweredByHeader,
              result: RenderResult.fromStatic(
                matchedSegment,
                RSC_CONTENT_TYPE_HEADER
              ),
              cacheControl: cacheEntry.cacheControl,
            })
          }

          // Cache miss. Either a cache entry for this route has not been generated
          // (which technically should not be possible when PPR is enabled, because
          // at a minimum there should always be a fallback entry) or there's no
          // match for the requested segment. Respond with a 404.
          res.statusCode = 404
          return sendRenderResult({
            req,
            res,
            generateEtags: nextConfig.generateEtags,
            poweredByHeader: nextConfig.poweredByHeader,
            result: RenderResult.EMPTY,
            cacheControl: cacheEntry.cacheControl,
          })
        }

        // Apply the selected entry's status before a platform callback can
        // deliver it. PPR Flight responses keep their request status.
        if (cachedData.status && (!isRSCRequest || !isPPREnabled)) {
          res.statusCode = cachedData.status
        }

        // RSC payloads encode redirects. The non-minimal server sends them with
        // a 200 status.
        if (
          !isMinimalMode &&
          cachedData.status &&
          RedirectStatusCode[cachedData.status] &&
          isRSCRequest
        ) {
          res.statusCode = 200
        }

        span?.setAttribute('http.status_code', res.statusCode)
        if (res.statusCode >= 500) {
          span?.setStatus({ code: SpanStatusCode.ERROR })
          span?.setAttribute('error.type', res.statusCode.toString())
        }

        // `onCacheEntry` lets the platform capture a freshly prerendered result
        // so the proxy can write it to the ISR cache; on deploy it returns true
        // and the function returns below. In debug-shell mode the render was
        // skipped and we only serve the already-cached shell, so there is nothing
        // to capture, and we need to reach the serve path below to close the
        // document. `onCacheEntry` is absent in `next start`/dev, so this guard
        // only affects the deploy (minimalMode) path.
        if (!isDebugStaticShell && (await invokeOnCacheEntry(cacheEntry))) {
          return null
        }

        if (cachedData.headers) {
          const headers = { ...cachedData.headers }
          if (isRSCRequest) {
            // This HTML-only marker would make bot policies bypass cached RSC.
            delete headers[NEXT_PRELUDE_METADATA_HEADER]
          }

          if (!isMinimalMode || !isSSG) {
            delete headers[NEXT_CACHE_TAGS_HEADER]
          }

          for (let [key, value] of Object.entries(headers)) {
            if (typeof value === 'undefined') continue

            if (Array.isArray(value)) {
              for (const v of value) {
                res.appendHeader(key, v)
              }
            } else if (typeof value === 'number') {
              value = value.toString()
              res.appendHeader(key, value)
            } else {
              res.appendHeader(key, value)
            }
          }
        }

        // Add the cache tags header to the response if it exists and we're in
        // minimal mode while rendering a static page.
        const tags = cachedData.headers?.[NEXT_CACHE_TAGS_HEADER]
        if (isMinimalMode && isSSG && tags && typeof tags === 'string') {
          res.setHeader(NEXT_CACHE_TAGS_HEADER, tags)
        }

        // Mark that the request did postpone.
        if (didPostpone && !isDynamicRSCResponse) {
          res.setHeader(NEXT_DID_POSTPONE_HEADER, '1')
        }

        // we don't go through this block when preview mode is true
        // as preview mode is a dynamic request (bypasses cache) and doesn't
        // generate both HTML and payloads in the same request so continue to just
        // return the generated payload
        if (isRSCRequest && !isDraftMode) {
          // If this is a dynamic RSC request, then stream the response.
          if (typeof cachedData.rscData === 'undefined') {
            // If the response is not an RSC response, then we can't serve it.
            if (cachedData.html.contentType !== RSC_CONTENT_TYPE_HEADER) {
              if (nextConfig.cacheComponents) {
                res.statusCode = 404
                return sendRenderResult({
                  req,
                  res,
                  generateEtags: nextConfig.generateEtags,
                  poweredByHeader: nextConfig.poweredByHeader,
                  result: RenderResult.EMPTY,
                  cacheControl: cacheEntry.cacheControl,
                })
              } else {
                // Otherwise this case is not expected.
                throw new InvariantError(
                  `Expected RSC response, got ${cachedData.html.contentType}`
                )
              }
            }

            return sendRenderResult({
              req,
              res,
              generateEtags: nextConfig.generateEtags,
              poweredByHeader: nextConfig.poweredByHeader,
              result: cachedData.html,
              cacheControl: cacheEntry.cacheControl,
            })
          }

          // As this isn't a prefetch request, we should serve the static flight
          // data.
          return sendRenderResult({
            req,
            res,
            generateEtags: nextConfig.generateEtags,
            poweredByHeader: nextConfig.poweredByHeader,
            result: RenderResult.fromStatic(
              cachedData.rscData,
              RSC_CONTENT_TYPE_HEADER
            ),
            cacheControl: cacheEntry.cacheControl,
          })
        }

        // This is a request for HTML data.
        const body = cachedData.html

        // Instant Navigation Testing API: under the instant lock we serve the
        // static shell as a complete document without resuming the dynamic
        // render, either recovering from an empty (blocking) shell or appending
        // the closing tags to a non-empty one.
        if (isInstantNavigationTest && isDebugStaticShell) {
          const isEmptyPrelude =
            typeof cachedData.postponed === 'string' &&
            entryBase.isEmptyHTMLPrelude(cachedData.postponed)

          if (isEmptyPrelude) {
            // A blocking route (a Suspense boundary above <body>, or `export
            // const instant = false`) has an empty static shell. Serving it under
            // the lock would be a blank document with no way to release the lock,
            // so every reload would render the same blank shell and leave the
            // user stuck. We surface the reason instead: in development we throw
            // so it shows as an error overlay (the catch below clears the instant
            // cookie via Set-Cookie); in production we serve a minimal document
            // whose script clears the cookie client-side, since on deploy the
            // edge has already served the cached shell and committed the response
            // headers and this function only resumes by appending to the body, so
            // a Set-Cookie could not take effect. `next start` reuses the same
            // document, where throwing would render only a generic "Internal
            // Server Error" page.
            if (routeModule.isDev === true) {
              throw new Error(
                `This route has no static shell to display while navigations are paused. Next.js has released the pause.\n\n` +
                  `Reload the page without pausing navigations in the Navigation Inspector. In a Playwright test, open the route outside \`instant()\` from @next/playwright. Check the terminal or browser for details about what blocked the route.\n\n` +
                  `Learn more: https://nextjs.org/docs/app/guides/instant-navigation#fixing-a-navigation-that-blocks`
              )
            }

            const recoveryHtml =
              `<!DOCTYPE html><html><head><meta charSet="utf-8"/></head><body>` +
              `<script>document.cookie="${NEXT_INSTANT_TEST_COOKIE}=; Path=/; Max-Age=0"</script>` +
              `<p>This route has no static shell to display while navigations are paused. Next.js has released the pause. Reload the page to continue.</p>` +
              `<p>For help finding what blocks the route, see ` +
              `<a href="https://nextjs.org/docs/app/guides/instant-navigation#fixing-a-navigation-that-blocks">Fixing a navigation that blocks</a>.</p>` +
              `</body></html>`

            return sendRenderResult({
              req,
              res,
              generateEtags: nextConfig.generateEtags,
              poweredByHeader: nextConfig.poweredByHeader,
              result: RenderResult.fromStatic(
                recoveryHtml,
                HTML_CONTENT_TYPE_HEADER
              ),
              cacheControl: { revalidate: 0, expire: undefined },
            })
          }

          // Non-empty shell: the cookie-guarded bootstrap that sets
          // self.__next_instant_test is embedded in the prerendered shell via
          // `bootstrapScriptContent`, so it is already present (in the served
          // shell for a fresh render, or in the cached prelude on deploy). The
          // Turbopack bootstrap is left out of the shell for the resume to
          // emit, so add it here. Append the closing tags so the browser can
          // parse a complete document.
          pushTurbopackBootstrap(body)
          body.push(
            new ReadableStream({
              start(controller) {
                controller.enqueue(ENCODED_TAGS.CLOSED.BODY_AND_HTML)
                controller.close()
              },
            })
          )
          return sendRenderResult({
            req,
            res,
            generateEtags: nextConfig.generateEtags,
            poweredByHeader: nextConfig.poweredByHeader,
            result: body,
            cacheControl: { revalidate: 0, expire: undefined },
          })
        }

        // If there's no postponed state, we should just serve the HTML. This
        // should also be the case for a resume request because it's completed
        // as a server render (rather than a static render).
        if (isMinimalMode || !didPostpone || isRSCRequest) {
          // If we're in test mode, we should add a sentinel chunk to the response
          // that's between the static and dynamic parts so we can compare the
          // chunks and add assertions.
          if (
            isMinimalMode &&
            process.env.__NEXT_TEST_MODE &&
            isPPREnabled &&
            body.contentType === HTML_CONTENT_TYPE_HEADER
          ) {
            // As we're in minimal mode, the static part would have already been
            // streamed first. The only part that this streams is the dynamic part
            // so we should FIRST stream the sentinel and THEN the dynamic part.
            body.unshift(createPPRBoundarySentinel())
          }

          return sendRenderResult({
            req,
            res,
            generateEtags: nextConfig.generateEtags,
            poweredByHeader: nextConfig.poweredByHeader,
            result: body,
            cacheControl: cacheEntry.cacheControl,
          })
        }

        // If we're debugging the static shell or the dynamic API accesses, we
        // should just serve the HTML without resuming the render. The returned
        // HTML will be the static shell so all the Dynamic API's will be used
        // during static generation.
        if (isDebugStaticShell || isDebugDynamicAccesses) {
          // The Turbopack bootstrap is left out of the shell for the resume to
          // emit, so add it here. Since we're not resuming the render, we need
          // to at least add the closing body and html tags to create valid
          // HTML.
          pushTurbopackBootstrap(body)
          body.push(
            new ReadableStream({
              start(controller) {
                controller.enqueue(ENCODED_TAGS.CLOSED.BODY_AND_HTML)
                controller.close()
              },
            })
          )

          return sendRenderResult({
            req,
            res,
            generateEtags: nextConfig.generateEtags,
            poweredByHeader: nextConfig.poweredByHeader,
            result: body,
            cacheControl: { revalidate: 0, expire: undefined },
          })
        }

        // If we're in test mode, we should add a sentinel chunk to the response
        // that's between the static and dynamic parts so we can compare the
        // chunks and add assertions.
        if (process.env.__NEXT_TEST_MODE) {
          body.push(createPPRBoundarySentinel())
        }

        resumeRender(body, cachedData.postponed, span)

        return sendRenderResult({
          req,
          res,
          generateEtags: nextConfig.generateEtags,
          poweredByHeader: nextConfig.poweredByHeader,
          result: body,
          // We don't want to cache the response if it has postponed data because
          // the response being sent to the client it's dynamic parts are streamed
          // to the client on the same request.
          cacheControl: { revalidate: 0, expire: undefined },
        })
      }

      return await handleResponse(requestSpan)
    } catch (err) {
      // If an Instant Navigation Testing document render fails (e.g. the page
      // blocks at the root with no Suspense boundary above it, producing an empty
      // or bailed-out static shell), clear the instant navigation cookie before
      // serving the error page. Otherwise the cookie would persist and every
      // reload would re-render the same broken shell, leaving the user stuck
      // without a way to release the lock.
      if (isInstantNavigationTest && !res.headersSent) {
        res.setHeader(
          'Set-Cookie',
          `${NEXT_INSTANT_TEST_COOKIE}=; Path=/; Max-Age=0`
        )
      }

      if (!(err instanceof NoFallbackError)) {
        const silenceLog = false
        await routeModule.onRequestError(
          req,
          err,
          {
            routerKind: 'App Router',
            routePath: srcPage,
            routeType: 'render',
            revalidateReason: getRevalidateReason({
              isStaticGeneration: isSSG,
              isOnDemandRevalidate,
            }),
          },
          silenceLog,
          routerServerContext
        )
      }

      // rethrow so that we can handle serving error page
      throw err
    }
  }

  return {
    __next_app__,
    routeModule,
    handler,
  }
}

// TODO: omit this from production builds, only test builds should include it
/**
 * Creates a readable stream that emits a PPR boundary sentinel.
 *
 * @returns A readable stream that emits a PPR boundary sentinel.
 */
function createPPRBoundarySentinel() {
  return new ReadableStream({
    start(controller) {
      controller.enqueue(
        new TextEncoder().encode('<!-- PPR_BOUNDARY_SENTINEL -->')
      )
      controller.close()
    },
  })
}
