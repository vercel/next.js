import {
  AppRouteRouteModule,
  type AppRouteRouteHandlerContext,
  type AppRouteRouteModuleOptions,
} from '../../server/route-modules/app-route/module.compiled'
import { RouteKind } from '../../server/route-kind'
import { patchFetch as _patchFetch } from '../../server/lib/patch-fetch'
import type { IncomingMessage, ServerResponse } from 'node:http'
import {
  addRequestMeta,
  getRequestMeta,
  NEXT_REQUEST_META,
  setRequestMeta,
  type NextIncomingMessage,
  type RequestMeta,
} from '../../server/request-meta'
import {
  getTracer,
  type Span,
  SpanStatusCode,
} from '../../server/lib/trace/tracer'
import { setManifestsSingleton } from '../../server/app-render/manifests-singleton'
import { normalizeAppPath } from '../../shared/lib/router/utils/app-paths'
import { NodeNextRequest, NodeNextResponse } from '../../server/base-http/node'
import { NextRequestAdapter } from '../../server/web/spec-extension/adapters/next-request'
import {
  BaseServerSpan,
  RouteModuleSpan,
} from '../../server/lib/trace/constants'
import { getRevalidateReason } from '../../server/instrumentation/utils'
import {
  sendResponse,
  sendResponseSyncOrAsync,
} from '../../server/send-response'
import { isNullBodyStatus } from '../../server/web/http'
import {
  fromNodeOutgoingHttpHeaders,
  toNodeOutgoingHttpHeaders,
} from '../../server/web/utils'
import { getCacheControlHeader } from '../../server/lib/cache-control'
import {
  INFINITE_CACHE,
  NEXT_CACHE_REVALIDATED_TAGS_HEADER,
  NEXT_CACHE_TAGS_HEADER,
} from '../../lib/constants'
import { NoFallbackError } from '../../shared/lib/no-fallback-error.external'
import { isRouteCacheOwner } from '../../server/lib/route-cache-key'
import {
  CachedRouteKind,
  type ResponseCacheEntry,
  type ResponseGenerator,
} from '../../server/response-cache'

// These are injected by the loader afterwards. This is injected as a variable
// instead of a replacement because this could also be `undefined` instead of
// an empty string.
declare const nextConfigOutput: AppRouteRouteModuleOptions['nextConfigOutput']

// We inject the nextConfigOutput here so that we can use them in the route
// module.
// INJECT:nextConfigOutput

const routeModule = new AppRouteRouteModule({
  definition: {
    kind: RouteKind.APP_ROUTE,
    page: 'VAR_DEFINITION_PAGE',
    pathname: 'VAR_DEFINITION_PATHNAME',
    filename: 'VAR_DEFINITION_FILENAME',
    bundlePath: 'VAR_DEFINITION_BUNDLE_PATH',
  },
  distDir: process.env.__NEXT_RELATIVE_DIST_DIR || '',
  relativeProjectDir: process.env.__NEXT_RELATIVE_PROJECT_DIR || '',
  resolvedPagePath: 'VAR_RESOLVED_PAGE_PATH',
  nextConfigOutput,
  // The lazy require factory ensures that:
  // - In dev: devRequestTimingInternalsEnd is set before userland executes,
  //   correctly attributing module load time to application-code rather than
  //   framework internals.
  // - In all modes: async modules (route files with top-level await) are
  //   handled correctly — require() returns a Promise for such modules, which
  //   ensureUserland() awaits before the first request is handled.
  userland: () => require('VAR_USERLAND') as typeof import('VAR_USERLAND'),
  // In Turbopack dev mode, also provide a synchronous per-request getter so
  // server HMR updates are picked up without re-executing the entry chunk.
  // Using require() (synchronous) avoids adding async overhead that would be
  // incorrectly attributed to application-code time in devRequestTiming.
  ...(process.env.TURBOPACK && process.env.__NEXT_DEV_SERVER
    ? {
        getUserland: () =>
          require('VAR_USERLAND') as typeof import('VAR_USERLAND'),
      }
    : {}),
})

// Pull out the exports that we need to expose from the module. This should
// be eliminated when we've moved the other routes to the new format. These
// are used to hook into the route.
const { workAsyncStorage, workUnitAsyncStorage, serverHooks } = routeModule

let normalizedTemplateSrcPage = 'VAR_DEFINITION_PAGE'
// turbopack doesn't normalize `/index` in the page name
// so we need to to process dynamic routes properly
// TODO: fix turbopack providing differing value from webpack
if (process.env.TURBOPACK) {
  normalizedTemplateSrcPage =
    normalizedTemplateSrcPage.replace(/\/index$/, '') || '/'
} else if (normalizedTemplateSrcPage === '/index') {
  // we always normalize /index specifically
  normalizedTemplateSrcPage = '/'
}
const normalizedSrcPage = normalizeAppPath(normalizedTemplateSrcPage)
const MULTI_ZONE_DRAFT_MODE =
  // TODO(as-any): pre-existing cast, not yet reviewed
  // eslint-disable-next-line @next/internal/no-as-any
  process.env.__NEXT_MULTI_ZONE_DRAFT_MODE as any as boolean

const RESOLVED_VOID: Promise<void> = Promise.resolve()

let cachedManifestsRegistered = false
let cachedSharedContext: { buildId: string; deploymentId: string } | undefined
let cachedExperimentalConfig:
  | {
      nextConfig: unknown
      value: AppRouteRouteHandlerContext['renderOpts']['experimental']
    }
  | undefined

const LAZY_INCREMENTAL_CACHE_SYMBOL = Symbol.for('next.lazyIncrementalCache')

type AppRoutePrepareResult = NonNullable<
  ReturnType<typeof routeModule.prepareSync>
>

type AppRouteHandlerCtx = {
  waitUntil?: (prom: Promise<void>) => void
  requestMeta?: RequestMeta
}

function consumeDefaultVaryHeader(req: IncomingMessage): string | undefined {
  const meta = (req as NextIncomingMessage)[NEXT_REQUEST_META]
  const vary = meta?.defaultVaryHeader
  if (vary !== undefined) {
    meta!.defaultVaryHeader = undefined
  }
  return vary
}

function consumeApplyCompression(
  req: IncomingMessage
): ((req: IncomingMessage, res: ServerResponse) => void) | undefined {
  const meta = (req as NextIncomingMessage)[NEXT_REQUEST_META]
  const fn = meta?.applyCompression
  if (fn !== undefined) {
    meta!.applyCompression = undefined
  }
  return fn
}

function flushDefaultVaryHeader(
  req: IncomingMessage,
  res: ServerResponse
): void {
  const applyCompression = consumeApplyCompression(req)
  if (applyCompression !== undefined) {
    applyCompression(req, res)
  }
  const vary = consumeDefaultVaryHeader(req)
  if (vary !== undefined && !res.headersSent) {
    res.appendHeader('vary', vary)
  }
}

class AppRouteRenderOpts {
  public readonly [LAZY_INCREMENTAL_CACHE_SYMBOL] = true
  public experimental: AppRouteRouteHandlerContext['renderOpts']['experimental']
  public cacheComponents: boolean
  public validationLevel: AppRouteRouteHandlerContext['renderOpts']['validationLevel']
  public isDraftMode: boolean
  public hmrRefreshHash: string | undefined
  public cacheLifeProfiles: AppRouteRouteHandlerContext['renderOpts']['cacheLifeProfiles']
  public staticPageGenerationTimeout: number | undefined
  public waitUntil: ((prom: Promise<void>) => void) | undefined
  public onAfterTaskError: undefined = undefined
  public fetchMetrics: AppRouteRouteHandlerContext['renderOpts']['fetchMetrics']
  public pendingWaitUntil: Promise<void> | undefined
  public collectedTags: string | undefined
  public collectedRevalidate: number | undefined
  public collectedExpire: number | undefined
  public collectedStale: number | undefined
  public internalCloseListeners: number = 0
  public readonly onClose: (callback: () => void) => void

  private _req: IncomingMessage
  private _nextConfig: AppRoutePrepareResult['nextConfig']
  private _previewProps: AppRoutePrepareResult['previewProps']
  private _prerenderManifest: AppRoutePrepareResult['prerenderManifest']
  private _isMinimalMode: boolean
  private _incrementalCache: ReturnType<
    typeof routeModule.createIncrementalCacheSync
  > | null

  constructor(
    req: IncomingMessage,
    res: ServerResponse,
    nextConfig: AppRoutePrepareResult['nextConfig'],
    experimental: AppRouteRouteHandlerContext['renderOpts']['experimental'],
    isDraftMode: boolean,
    hmrRefreshHash: string | undefined,
    waitUntil: ((prom: Promise<void>) => void) | undefined,
    eagerIncrementalCache: ReturnType<
      typeof routeModule.createIncrementalCacheSync
    > | null,
    previewProps: AppRoutePrepareResult['previewProps'],
    prerenderManifest: AppRoutePrepareResult['prerenderManifest'],
    isMinimalMode: boolean
  ) {
    this.experimental = experimental
    this.cacheComponents = Boolean(nextConfig.cacheComponents)
    this.validationLevel =
      nextConfig.experimental.instantInsights.validationLevel
    this.isDraftMode = isDraftMode
    this.hmrRefreshHash = hmrRefreshHash
    this.cacheLifeProfiles = nextConfig.cacheLife
    this.staticPageGenerationTimeout = nextConfig.staticPageGenerationTimeout
    this.waitUntil = waitUntil
    this._req = req
    this._nextConfig = nextConfig
    this._previewProps = previewProps
    this._prerenderManifest = prerenderManifest
    this._isMinimalMode = isMinimalMode
    this._incrementalCache = eagerIncrementalCache
    this.onClose = (callback: () => void): void => {
      if (res.closed) {
        callback()
      } else {
        this.internalCloseListeners++
        res.once('close', callback)
      }
    }
  }

  get incrementalCache() {
    if (!this._incrementalCache) {
      this._incrementalCache = routeModule.createIncrementalCacheSync(
        this._req,
        this._nextConfig,
        this._previewProps,
        this._prerenderManifest,
        this._isMinimalMode
      )
      this._incrementalCache?.resetRequestCache()
    }
    return this._incrementalCache
  }

  set incrementalCache(
    value: ReturnType<typeof routeModule.createIncrementalCacheSync> | null
  ) {
    this._incrementalCache = value
  }
}

function getCachedExperimentalConfig(
  nextConfig: AppRoutePrepareResult['nextConfig']
): AppRouteRouteHandlerContext['renderOpts']['experimental'] {
  if (cachedExperimentalConfig?.nextConfig === nextConfig) {
    return cachedExperimentalConfig.value
  }
  const value: AppRouteRouteHandlerContext['renderOpts']['experimental'] = {
    authInterrupts: Boolean(nextConfig.experimental.authInterrupts),
    useCacheTimeout: nextConfig.experimental.useCacheTimeout,
    durableUseCacheEntries: Boolean(
      nextConfig.experimental.durableUseCacheEntries
    ),
  }
  cachedExperimentalConfig = { nextConfig, value }
  return value
}

function getCachedSharedContext(
  buildId: string,
  deploymentId: string
): { buildId: string; deploymentId: string } {
  if (
    cachedSharedContext &&
    cachedSharedContext.buildId === buildId &&
    cachedSharedContext.deploymentId === deploymentId
  ) {
    return cachedSharedContext
  }
  return (cachedSharedContext = { buildId, deploymentId })
}

function registerManifestsOnce(
  srcPage: string,
  clientReferenceManifest: AppRoutePrepareResult['clientReferenceManifest'],
  serverActionsManifest: AppRoutePrepareResult['serverActionsManifest']
): void {
  if (
    !cachedManifestsRegistered &&
    serverActionsManifest &&
    clientReferenceManifest
  ) {
    setManifestsSingleton({
      page: srcPage,
      clientReferenceManifest,
      serverActionsManifest,
    })
    if (!routeModule.isDev) {
      cachedManifestsRegistered = true
    }
  }
}

function buildHandlerContext(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: AppRouteHandlerCtx,
  prepareResult: AppRoutePrepareResult,
  eagerIncrementalCache: ReturnType<
    typeof routeModule.createIncrementalCacheSync
  > | null,
  isMinimalMode: boolean
): AppRouteRouteHandlerContext & {
  renderOpts: AppRouteRouteHandlerContext['renderOpts'] & {
    internalCloseListeners: number
  }
} {
  const {
    buildId,
    deploymentId,
    params,
    nextConfig,
    parsedUrl,
    originalPathname,
    isDraftMode,
    prerenderManifest,
    previewProps,
  } = prepareResult

  const renderOpts = new AppRouteRenderOpts(
    req,
    res,
    nextConfig,
    getCachedExperimentalConfig(nextConfig),
    isDraftMode,
    getRequestMeta(req, 'hmrRefreshHash'),
    ctx.waitUntil,
    eagerIncrementalCache,
    previewProps,
    prerenderManifest,
    isMinimalMode
  ) as unknown as AppRouteRouteHandlerContext['renderOpts'] & {
    internalCloseListeners: number
  }

  return {
    params,
    previewProps,
    renderOpts,
    sharedContext: getCachedSharedContext(buildId, deploymentId),
    requestUrl: {
      pathname: originalPathname,
      search: parsedUrl.search || '',
    },
  }
}

function shouldInitializeIncrementalCacheEagerly(
  req: IncomingMessage,
  nextConfig: Parameters<typeof routeModule.isIncrementalCacheReady>[0],
  isIsr: boolean,
  isMinimalMode: boolean,
  isOnDemandRevalidate: boolean
): boolean {
  if (
    isIsr ||
    !routeModule.isUserlandLoaded() ||
    routeModule.isDev ||
    isOnDemandRevalidate ||
    (isMinimalMode && Boolean(req.headers[NEXT_CACHE_REVALIDATED_TAGS_HEADER]))
  ) {
    return true
  }
  const globalIncrementalCache = (
    globalThis as typeof globalThis & {
      __incrementalCache?: {
        isOnDemandRevalidate?: boolean
        revalidatedTags?: readonly string[]
      }
    }
  ).__incrementalCache
  return (
    !globalIncrementalCache ||
    Boolean(globalIncrementalCache.isOnDemandRevalidate) ||
    Boolean(
      globalIncrementalCache.revalidatedTags &&
      globalIncrementalCache.revalidatedTags.length > 0
    ) ||
    !routeModule.isIncrementalCacheReady(nextConfig)
  )
}

function patchFetch() {
  return _patchFetch({
    workAsyncStorage,
    workUnitAsyncStorage,
  })
}

export {
  routeModule,
  workAsyncStorage,
  workUnitAsyncStorage,
  serverHooks,
  patchFetch,
}

export function handler(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: AppRouteHandlerCtx
): Promise<void | null> {
  try {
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
    const srcPage = normalizedTemplateSrcPage
    const multiZoneDraftMode = MULTI_ZONE_DRAFT_MODE

    const tracer = getTracer()
    if (routeModule.isInstrumentationReady()) {
      if (!tracer.isTracingActive()) {
        const result = handleRequestSyncOrAsync(
          req,
          res,
          ctx,
          srcPage,
          multiZoneDraftMode
        )
        return result === undefined ? RESOLVED_VOID : result
      }

      const result = routeModule.traceRequestSyncOrAsync(
        req,
        {
          tracer,
          spanName: `${req.method || 'GET'} ${srcPage}`,
          httpTarget: req.url,
          instrumentation: undefined,
        },
        (requestSpan, requestRootSpan) =>
          handleRequestSyncOrAsync(
            req,
            res,
            ctx,
            srcPage,
            multiZoneDraftMode,
            tracer,
            requestSpan,
            requestRootSpan,
            true
          )
      )
      return result === undefined ? RESOLVED_VOID : result
    }

    return handlerWithTracing(
      req,
      res,
      ctx,
      srcPage,
      multiZoneDraftMode,
      tracer
    )
  } catch (err) {
    // Flush any deferred compression/Vary header before propagating pre-commit
    // exceptions (e.g. synchronous throws from prepareSync) to the outer 500 handler.
    flushDefaultVaryHeader(req, res)
    if (ctx.requestMeta?.applyCompression !== undefined) {
      const fn = ctx.requestMeta.applyCompression
      ctx.requestMeta.applyCompression = undefined
      fn(req, res)
    }
    if (ctx.requestMeta?.defaultVaryHeader !== undefined) {
      const vary = ctx.requestMeta.defaultVaryHeader
      ctx.requestMeta.defaultVaryHeader = undefined
      if (!res.headersSent) {
        res.appendHeader('vary', vary)
      }
    }
    return Promise.reject(err)
  }
}

async function handlerWithTracing(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: AppRouteHandlerCtx,
  srcPage: string,
  multiZoneDraftMode: boolean,
  tracer: ReturnType<typeof getTracer>
) {
  flushDefaultVaryHeader(req, res)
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
      tracer,
      spanName: `${req.method || 'GET'} ${srcPage}`,
      httpTarget: req.url,
      instrumentation,
    },
    (requestSpan, requestRootSpan) =>
      handleRequestAsync(
        req,
        res,
        ctx,
        srcPage,
        multiZoneDraftMode,
        requestSpan,
        requestRootSpan,
        true
      )
  )
}

function finalizeRequestSpan(
  res: ServerResponse,
  method: string,
  tracer: ReturnType<typeof getTracer>,
  currentSpan: Span | undefined,
  requestRootSpan: Span | undefined
): void {
  if (!currentSpan) {
    return
  }

  const statusCode = res.statusCode

  currentSpan.setAttributes({
    'http.status_code': statusCode,
    'next.rsc': false,
  })

  if (statusCode && statusCode >= 500) {
    // For 5xx status codes: SHOULD be set to 'Error' span status.
    // x-ref: https://opentelemetry.io/docs/specs/semconv/http/http-spans/#status
    currentSpan.setStatus({
      code: SpanStatusCode.ERROR,
    })
    // For span status 'Error', SHOULD set 'error.type' attribute.
    currentSpan.setAttribute('error.type', statusCode.toString())
  }

  const rootSpanAttributes = tracer.getRootSpanAttributes()
  // We were unable to get attributes, probably OTEL is not enabled
  if (!rootSpanAttributes) {
    return
  }

  if (
    rootSpanAttributes.get('next.span_type') !== BaseServerSpan.handleRequest
  ) {
    console.warn(
      `Unexpected root span type '${rootSpanAttributes.get(
        'next.span_type'
      )}'. Please report this Next.js issue https://github.com/vercel/next.js`
    )
    return
  }

  const route = rootSpanAttributes.get('next.route') || normalizedSrcPage
  const name = `${method} ${route}`

  currentSpan.setAttributes({
    'next.route': route,
    'http.route': route,
    'next.span_name': name,
  })
  currentSpan.updateName(name)

  // Propagate http.route to the request's root span if it isn't the
  // request span (e.g. a platform-created HTTP span in adapter
  // deployments).
  if (requestRootSpan && requestRootSpan !== currentSpan) {
    requestRootSpan.setAttribute('http.route', route)
    requestRootSpan.updateName(name)
  }
}

function executeNonIsrSyncOrAsync(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: AppRouteHandlerCtx,
  prepareResult: AppRoutePrepareResult,
  eagerIncrementalCache: ReturnType<
    typeof routeModule.createIncrementalCacheSync
  > | null,
  isMinimalMode: boolean,
  tracer?: ReturnType<typeof getTracer>,
  requestSpan?: Span,
  requestRootSpan?: Span,
  tracingActive = false
): void | Promise<void> {
  const { routerServerContext, isOnDemandRevalidate } = prepareResult

  const context = buildHandlerContext(
    req,
    res,
    ctx,
    prepareResult,
    eagerIncrementalCache,
    isMinimalMode
  )
  const nodeNextReq = new NodeNextRequest(req)
  const nodeNextRes = new NodeNextResponse(res)
  const nextReq = NextRequestAdapter.fromNodeNextRequestLazy(
    nodeNextReq,
    res,
    () => {
      context.renderOpts.internalCloseListeners++
    }
  )

  const finishResponse = (response: Response): void | Promise<void> => {
    ;(
      req as IncomingMessage & {
        fetchMetrics?: AppRouteRouteHandlerContext['renderOpts']['fetchMetrics']
      }
    ).fetchMetrics = context.renderOpts.fetchMetrics
    let pendingWaitUntil = context.renderOpts.pendingWaitUntil
    if (pendingWaitUntil && ctx.waitUntil) {
      ctx.waitUntil(pendingWaitUntil)
      pendingWaitUntil = undefined
    }
    const detached = Boolean(
      routerServerContext?.isWrappedByNextServer && !isMinimalMode
    )
    return sendResponseSyncOrAsync(
      nodeNextReq,
      nodeNextRes,
      response,
      pendingWaitUntil,
      detached,
      consumeDefaultVaryHeader(req),
      context.renderOpts.internalCloseListeners,
      consumeApplyCompression(req),
      !tracingActive
    )
  }

  const handleError = async (err: unknown) => {
    flushDefaultVaryHeader(req, res)
    if (!(err instanceof NoFallbackError)) {
      await routeModule.onRequestError(
        req,
        err,
        {
          routerKind: 'App Router',
          routePath: normalizedSrcPage,
          routeType: 'route',
          revalidateReason: getRevalidateReason({
            isStaticGeneration: false,
            isOnDemandRevalidate,
          }),
        },
        false,
        routerServerContext
      )
    }
    if (res.headersSent) {
      if (requestSpan) {
        const error =
          err instanceof Error ? err : new Error('Unknown app route error')
        requestSpan.recordException(error)
        requestSpan.setStatus({
          code: SpanStatusCode.ERROR,
          message: error.message,
        })
        requestSpan.setAttribute('error.type', error.name)
      }
      if (!res.writableEnded && !res.destroyed) {
        res.end()
      }
    } else {
      await sendResponse(
        nodeNextReq,
        nodeNextRes,
        new Response(null, { status: 500 })
      )
    }
  }

  if (!tracingActive) {
    try {
      const maybePromise = routeModule.handleSyncOrAsync(
        nextReq,
        context,
        false
      )
      if (maybePromise instanceof Promise) {
        return maybePromise
          .then((response) => finishResponse(response))
          .catch(handleError)
      }
      const sent = finishResponse(maybePromise)
      return sent instanceof Promise ? sent.catch(handleError) : undefined
    } catch (err) {
      return handleError(err)
    }
  }

  const method = req.method || 'GET'
  const finalize = () => {
    if (tracer) {
      finalizeRequestSpan(res, method, tracer, requestSpan, requestRootSpan)
    }
  }
  const handleErrorAndFinalize = (err: unknown): Promise<void> =>
    handleError(err).then(
      () => {
        finalize()
      },
      (handleErr) => {
        finalize()
        throw handleErr
      }
    )

  try {
    const maybePromise = routeModule.handleSyncOrAsync(nextReq, context, true)
    if (maybePromise instanceof Promise) {
      return maybePromise.then((response) => {
        try {
          const sent = finishResponse(response)
          if (sent instanceof Promise) {
            return sent.then(finalize, handleErrorAndFinalize)
          }
          finalize()
        } catch (err) {
          return handleErrorAndFinalize(err)
        }
      }, handleErrorAndFinalize)
    }
    const sent = finishResponse(maybePromise)
    if (sent instanceof Promise) {
      return sent.then(finalize, handleErrorAndFinalize)
    }
    finalize()
    return
  } catch (err) {
    return handleErrorAndFinalize(err)
  }
}

function handleRequestSyncOrAsync(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: AppRouteHandlerCtx,
  srcPage: string,
  multiZoneDraftMode: boolean,
  tracer?: ReturnType<typeof getTracer>,
  requestSpan?: Span,
  requestRootSpan?: Span,
  tracingActive = false
): void | Promise<void | null> {
  const prepareResult =
    tracingActive && tracer
      ? tracer.trace(
          RouteModuleSpan.prepare,
          { spanName: 'prepare route module' },
          () =>
            routeModule.prepareSync(
              req,
              res,
              {
                srcPage,
                multiZoneDraftMode,
              },
              true
            )
        )
      : routeModule.prepareSync(req, res, {
          srcPage,
          multiZoneDraftMode,
        })

  if (!prepareResult) {
    flushDefaultVaryHeader(req, res)
    res.statusCode = 400
    res.end('Bad Request')
    ctx.waitUntil?.(RESOLVED_VOID)
    return
  }

  const {
    nextConfig,
    prerenderManifest,
    isOnDemandRevalidate,
    revalidateOnlyGenerated,
    resolvedPathname,
    clientReferenceManifest,
    serverActionsManifest,
    routerServerContext,
  } = prepareResult

  const isPrerendered =
    Boolean(prerenderManifest.routes[resolvedPathname]) &&
    (routeModule.isDev ||
      isRouteCacheOwner(
        resolvedPathname,
        routeModule.cacheOwner,
        prerenderManifest.routes[resolvedPathname]
      ))

  const isIsr = Boolean(
    prerenderManifest.dynamicRoutes[normalizedSrcPage] || isPrerendered
  )

  const isMinimalMode = Boolean(getRequestMeta(req, 'minimalMode'))
  const existingIncrementalCache =
    getRequestMeta(req, 'incrementalCache') ?? null

  // Delegate ISR, cold route userland (whose top-level evaluation / top-level
  // await may call unstable_cache() before createWorkStore runs and thus reads
  // globalThis.__incrementalCache), dev mode (where Turbopack HMR may
  // re-evaluate userland via getUserland), on-demand revalidation, minimal-mode
  // revalidated-tags requests, stale revalidation global caches, or
  // uninitialized custom cache handlers to the async handler, reusing
  // prepareResult so req.url is not mutated twice.
  if (
    isIsr ||
    (!existingIncrementalCache &&
      shouldInitializeIncrementalCacheEagerly(
        req,
        nextConfig,
        isIsr,
        isMinimalMode,
        isOnDemandRevalidate
      )) ||
    (!isMinimalMode && isOnDemandRevalidate && revalidateOnlyGenerated)
  ) {
    return handleRequestAsync(
      req,
      res,
      ctx,
      srcPage,
      multiZoneDraftMode,
      requestSpan,
      requestRootSpan,
      tracingActive,
      prepareResult
    )
  }

  registerManifestsOnce(srcPage, clientReferenceManifest, serverActionsManifest)

  if (existingIncrementalCache) {
    existingIncrementalCache.resetRequestCache()
    ;(
      globalThis as typeof globalThis & { __incrementalCache?: unknown }
    ).__incrementalCache = existingIncrementalCache
  }

  const method = req.method
  if (method === 'TRACE' || method === 'TRACK' || method === 'CONNECT') {
    flushDefaultVaryHeader(req, res)
    res.statusCode = 405
    res.end()
    return
  }

  // When invoked directly, the request span was started before `prepare`;
  // record the request target as normalized by it. next-server's request span
  // already has it.
  if (
    tracingActive &&
    !routerServerContext?.isWrappedByNextServer &&
    req.url !== undefined
  ) {
    requestSpan?.setAttribute('http.target', req.url)
  }

  return executeNonIsrSyncOrAsync(
    req,
    res,
    ctx,
    prepareResult,
    existingIncrementalCache,
    isMinimalMode,
    tracer,
    requestSpan,
    requestRootSpan,
    tracingActive
  )
}

async function handleRequestAsync(
  req: IncomingMessage,
  res: ServerResponse,
  ctx: AppRouteHandlerCtx,
  srcPage: string,
  multiZoneDraftMode: boolean,
  requestSpan: Span | undefined,
  requestRootSpan: Span | undefined,
  tracingActive: boolean,
  existingPrepareResult?: AppRoutePrepareResult
) {
  flushDefaultVaryHeader(req, res)
  const prepareResult =
    existingPrepareResult ??
    (!tracingActive && routeModule.isInstrumentationReady()
      ? routeModule.prepareSync(req, res, {
          srcPage,
          multiZoneDraftMode,
        })
      : await routeModule.prepare(req, res, {
          srcPage,
          multiZoneDraftMode,
        }))

  if (!prepareResult) {
    res.statusCode = 400
    res.end('Bad Request')
    ctx.waitUntil?.(RESOLVED_VOID)
    return null
  }

  const {
    nextConfig,
    parsedUrl,
    isDraftMode,
    prerenderManifest,
    routerServerContext,
    isOnDemandRevalidate,
    revalidateOnlyGenerated,
    resolvedPathname,
    clientReferenceManifest,
    serverActionsManifest,
    previewProps,
  } = prepareResult

  // Only this route's prerenders can establish ISR or admit generated params.
  const isPrerendered =
    Boolean(prerenderManifest.routes[resolvedPathname]) &&
    (routeModule.isDev ||
      isRouteCacheOwner(
        resolvedPathname,
        routeModule.cacheOwner,
        prerenderManifest.routes[resolvedPathname]
      ))

  const isIsr = Boolean(
    prerenderManifest.dynamicRoutes[normalizedSrcPage] || isPrerendered
  )

  const render404 = async () => {
    // TODO: should route-module itself handle rendering the 404
    if (routerServerContext?.render404) {
      await routerServerContext.render404(req, res, parsedUrl, false)
    } else {
      res.end('This page could not be found')
    }
    return null
  }

  if (isIsr && !isDraftMode) {
    const prerenderInfo = prerenderManifest.dynamicRoutes[normalizedSrcPage]

    if (prerenderInfo) {
      if (prerenderInfo.fallback === false && !isPrerendered) {
        if (nextConfig.adapterPath) {
          return await render404()
        }
        throw new NoFallbackError()
      }
    }
  }

  let cacheKey: string | null = null

  if (isIsr && !routeModule.isDev && !isDraftMode) {
    cacheKey = resolvedPathname
    // ensure /index and / is normalized to one key
    cacheKey = cacheKey === '/index' ? '/' : cacheKey
  }

  // Before rendering (which initializes component tree modules), we have to
  // set the reference manifests to our global store so Server Action's
  // encryption util can access to them at the top level of the page module.
  registerManifestsOnce(srcPage, clientReferenceManifest, serverActionsManifest)

  const method = req.method || 'GET'
  const tracer = getTracer()
  const isWrappedByNextServer = Boolean(
    routerServerContext?.isWrappedByNextServer
  )
  const isMinimalMode = Boolean(getRequestMeta(req, 'minimalMode'))

  let eagerIncrementalCache = getRequestMeta(req, 'incrementalCache') ?? null
  if (
    !eagerIncrementalCache &&
    shouldInitializeIncrementalCacheEagerly(
      req,
      nextConfig,
      isIsr,
      isMinimalMode,
      isOnDemandRevalidate
    )
  ) {
    eagerIncrementalCache = await routeModule.getIncrementalCache(
      req,
      nextConfig,
      previewProps,
      prerenderManifest,
      isMinimalMode
    )
  }

  if (eagerIncrementalCache) {
    eagerIncrementalCache.resetRequestCache()
    ;(
      globalThis as typeof globalThis & { __incrementalCache?: unknown }
    ).__incrementalCache = eagerIncrementalCache
  }

  // Fetch forbids these methods, so constructing a NextRequest would throw
  // before the route can return a Method Not Allowed response.
  if (
    req.method === 'TRACE' ||
    req.method === 'TRACK' ||
    req.method === 'CONNECT'
  ) {
    res.statusCode = 405
    res.end()
    return null
  }

  if (
    !isIsr &&
    !tracingActive &&
    !(!isMinimalMode && isOnDemandRevalidate && revalidateOnlyGenerated)
  ) {
    await executeNonIsrSyncOrAsync(
      req,
      res,
      ctx,
      prepareResult,
      eagerIncrementalCache,
      isMinimalMode
    )
    return
  }

  const context = buildHandlerContext(
    req,
    res,
    ctx,
    prepareResult,
    eagerIncrementalCache,
    isMinimalMode
  )
  const nodeNextReq = new NodeNextRequest(req)
  const nodeNextRes = new NodeNextResponse(res)
  const nextReq = NextRequestAdapter.fromNodeNextRequestLazy(
    nodeNextReq,
    res,
    () => {
      context.renderOpts.internalCloseListeners++
    }
  )

  const responseGenerator: ResponseGenerator = async ({
    previousCacheEntry,
  }) => {
    try {
      if (
        !isMinimalMode &&
        isOnDemandRevalidate &&
        revalidateOnlyGenerated &&
        !previousCacheEntry
      ) {
        res.statusCode = 404
        // on-demand revalidate always sets this header
        res.setHeader('x-nextjs-cache', 'REVALIDATED')
        res.end('This page could not be found')
        return null
      }

      const response =
        cacheKey === null
          ? await routeModule.handle(nextReq, context)
          : await routeModule.prerender(nextReq, context)

      ;(
        req as IncomingMessage & {
          fetchMetrics?: AppRouteRouteHandlerContext['renderOpts']['fetchMetrics']
        }
      ).fetchMetrics = context.renderOpts.fetchMetrics
      let pendingWaitUntil = context.renderOpts.pendingWaitUntil

      // Attempt using provided waitUntil if available
      // if it's not we fallback to sendResponse's handling
      if (pendingWaitUntil) {
        if (ctx.waitUntil) {
          ctx.waitUntil(pendingWaitUntil)
          pendingWaitUntil = undefined
        }
      }
      const cacheTags = context.renderOpts.collectedTags

      // If the request is for a static response, we can cache it so long
      // as it's not edge.
      if (isIsr) {
        const blob = await response.blob()

        // Copy the headers from the response.
        const headers = toNodeOutgoingHttpHeaders(response.headers)

        if (cacheTags) {
          headers[NEXT_CACHE_TAGS_HEADER] = cacheTags
        }

        if (!headers['content-type'] && blob.type) {
          headers['content-type'] = blob.type
        }

        const revalidate =
          typeof context.renderOpts.collectedRevalidate === 'undefined' ||
          context.renderOpts.collectedRevalidate >= INFINITE_CACHE
            ? false
            : context.renderOpts.collectedRevalidate

        const expire =
          typeof context.renderOpts.collectedExpire === 'undefined' ||
          context.renderOpts.collectedExpire >= INFINITE_CACHE
            ? // Fall back to the global `expireTime` config when the
              // route has a numeric `revalidate` but didn't declare an
              // explicit `expire` (e.g. via `cacheLife`). This mirrors the
              // build-time fallback in `build/index.ts` so cache entries
              // and the response Cache-Control header agree on the route's
              // effective expire. Routes that opt out of revalidation
              // (`revalidate: false`) or that are dynamic (`revalidate: 0`)
              // keep `expire: undefined`.
              revalidate !== false && revalidate > 0
              ? nextConfig.expireTime
              : undefined
            : context.renderOpts.collectedExpire

        // Create the cache entry for the response.
        const cacheEntry: ResponseCacheEntry = {
          value: {
            kind: CachedRouteKind.APP_ROUTE,
            status: response.status,
            body: Buffer.from(await blob.arrayBuffer()),
            headers,
          },
          cacheControl: { revalidate, expire },
        }

        return cacheEntry
      } else {
        // send response without caching if not ISR
        await sendResponse(
          nodeNextReq,
          nodeNextRes,
          response,
          pendingWaitUntil,
          undefined,
          context.renderOpts.internalCloseListeners
        )
        return null
      }
    } catch (err) {
      // if this is a background revalidate we need to report
      // the request error here as it won't be bubbled
      if (previousCacheEntry?.isStale) {
        const silenceLog = false
        await routeModule.onRequestError(
          req,
          err,
          {
            routerKind: 'App Router',
            routePath: srcPage,
            routeType: 'route',
            revalidateReason: getRevalidateReason({
              isStaticGeneration: cacheKey !== null,
              isOnDemandRevalidate,
            }),
          },
          silenceLog,
          routerServerContext
        )
      }
      throw err
    }
  }

  const handleResponse = async (currentSpan: Span | undefined) => {
    try {
      if (!isIsr) {
        // Non-ISR routes always have cacheKey === null, so ResponseCache is a
        // pass-through. Calling responseGenerator directly avoids allocating a
        // ResponseCache and constructing a second IncrementalCache per request.
        await responseGenerator({
          hasResolved: false,
          previousCacheEntry: null,
        })
        return
      }

      const cacheEntry = await routeModule.handleResponse({
        req,
        nextConfig,
        cacheKey,
        routeKind: RouteKind.APP_ROUTE,
        isFallback: false,
        previewProps,
        prerenderManifest,
        isRoutePPREnabled: false,
        isOnDemandRevalidate,
        revalidateOnlyGenerated,
        responseGenerator,
        waitUntil: ctx.waitUntil,
        isMinimalMode,
      })

      if (cacheEntry !== null && 'error' in cacheEntry) {
        throw cacheEntry.error
      }

      if (cacheEntry?.value?.kind !== CachedRouteKind.APP_ROUTE) {
        throw new Error(
          `Invariant: app-route received invalid cache entry ${cacheEntry?.value?.kind}`
        )
      }

      if (!isMinimalMode) {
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

      // Draft mode should never be cached
      if (isDraftMode) {
        res.setHeader(
          'Cache-Control',
          'private, no-cache, no-store, max-age=0, must-revalidate'
        )
      }

      const headers = fromNodeOutgoingHttpHeaders(cacheEntry.value.headers)

      if (!(isMinimalMode && isIsr)) {
        headers.delete(NEXT_CACHE_TAGS_HEADER)
      }

      // If cache control is already set on the response we don't
      // override it to allow users to customize it via next.config
      if (
        cacheEntry.cacheControl &&
        !res.getHeader('Cache-Control') &&
        !headers.get('Cache-Control')
      ) {
        headers.set(
          'Cache-Control',
          getCacheControlHeader(cacheEntry.cacheControl)
        )
      }

      const status = cacheEntry.value.status || 200
      // The cached body is an empty buffer for null body statuses, which the
      // Response constructor rejects.
      const body = isNullBodyStatus(status) ? null : cacheEntry.value.body
      await sendResponse(
        nodeNextReq,
        nodeNextRes,
        // @ts-expect-error - Argument of type 'Buffer<ArrayBufferLike>' is not assignable to parameter of type 'BodyInit | null | undefined'.
        new Response(body, { headers, status })
      )
      return
    } catch (err) {
      if (!(err instanceof NoFallbackError)) {
        const silenceLog = false
        await routeModule.onRequestError(
          req,
          err,
          {
            routerKind: 'App Router',
            routePath: normalizedSrcPage,
            routeType: 'route',
            revalidateReason: getRevalidateReason({
              isStaticGeneration: cacheKey !== null,
              isOnDemandRevalidate,
            }),
          },
          silenceLog,
          routerServerContext
        )
      }

      // rethrow so that we can handle serving error page

      // If this is during static generation, throw the error again.
      if (isIsr) throw err

      // Otherwise, send a 500 response unless the original response has
      // already committed. In that case, preserve its status code for
      // telemetry while still recording the failure and terminating a response
      // that the failed pipeline left open.
      if (res.headersSent) {
        if (currentSpan) {
          const error =
            err instanceof Error ? err : new Error('Unknown app route error')
          currentSpan.recordException(error)
          currentSpan.setStatus({
            code: SpanStatusCode.ERROR,
            message: error.message,
          })
          currentSpan.setAttribute('error.type', error.name)
        }
        if (!res.writableEnded && !res.destroyed) {
          res.end()
        }
      } else {
        await sendResponse(
          nodeNextReq,
          nodeNextRes,
          new Response(null, { status: 500 })
        )
      }
      return
    } finally {
      finalizeRequestSpan(res, method, tracer, currentSpan, requestRootSpan)
    }
  }

  // When invoked directly, the request span was started before `prepare`;
  // record the request target as normalized by it. next-server's request span
  // already has it.
  if (!isWrappedByNextServer && req.url !== undefined) {
    requestSpan?.setAttribute('http.target', req.url)
  }
  await handleResponse(requestSpan)
}
