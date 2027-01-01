// this must come first as it includes require hooks
import type { WorkerRequestHandler, WorkerUpgradeHandler } from './types'
import type { DevBundler, ServerFields } from './router-utils/setup-dev-bundler'
import type { NextUrlWithParsedQuery, RequestMeta } from '../request-meta'

// This is required before other imports to ensure the require hook is setup.
import '../node-environment'
import '../require-hook'

import url from 'url'
import path from 'path'
import type { IncomingMessage, ServerResponse } from 'http'
import type { PrerenderManifest } from '../../build'
import { loadManifest } from '../load-manifest.external'
import type { RouteMatch } from '../route-matches/route-match'
import { RouteKind } from '../route-kind'
import { denormalizePagePath } from '../../shared/lib/page-path/denormalize-page-path'
import { getResponseCacheOwner, isRouteCacheOwner } from './route-cache-key'
import { formatHostname } from './format-hostname'
import { createProductionRouteMatcher } from './router-utils/production-route-matcher'
import loadConfig, { type ConfiguredExperimentalFeature } from '../config'
import { finalizeBundlerFromConfig, getBundlerFromEnv } from '../../lib/bundler'
import {
  buildProductionStaticRouteIndex,
  resolveStaticRouteFile,
  serveStatic,
  serveStaticAssetFast,
  serveStaticRouteFast,
  STATIC_ROUTE_INVALIDATOR_SYMBOL,
  type ResolveStaticRouteOptions,
  type StaticRouteInvalidator,
  type StaticRouteMeta,
} from '../serve-static'
import setupDebug from 'next/dist/compiled/debug'
import * as Log from '../../build/output/log'
import {
  isUnhandledRejectionListenerRegistered,
  registerUnhandledRejectionListener,
} from '../node-environment-extensions/process-error-handlers'
import { DecodeError } from '../../shared/lib/utils'
import { InvalidGoProxyRequestError } from './native-proxy-matcher'
import { deobfuscateText } from '../../shared/lib/magic-identifier'
import { findPagesDir } from '../../lib/find-pages-dir'
import { setupFsCheck } from './router-utils/filesystem'
import { proxyRequest } from './router-utils/proxy-request'
import { isAbortError, streamToNodeResponse } from '../pipe-readable'
import { getResolveRoutes } from './router-utils/resolve-routes'
import { addRequestMeta, getRequestMeta } from '../request-meta'
import { pathHasPrefix } from '../../shared/lib/router/utils/path-has-prefix'
import { removePathPrefix } from '../../shared/lib/router/utils/remove-path-prefix'
import setupCompression from 'next/dist/compiled/compression'
import { releaseCompressionStream } from './release-compression-stream'
import { signalFromNodeResponse } from '../web/spec-extension/adapters/next-request'
import { isNonHtmlSecFetchDest } from './is-non-html-sec-fetch-dest'
import { parseUrl as parseUrlUtil } from '../../shared/lib/router/utils/parse-url'

import {
  PHASE_PRODUCTION_SERVER,
  PRERENDER_MANIFEST,
  PHASE_DEVELOPMENT_SERVER,
  REQUEST_INSIGHTS_DEV_ENDPOINT,
  UNDERSCORE_NOT_FOUND_ROUTE,
} from '../../shared/lib/constants'
import { RedirectStatusCode } from '../../client/components/redirect-status-code'
import { DevBundlerService } from './dev-bundler-service'
import { type Span, trace } from '../../trace'
import { ensureLeadingSlash } from '../../shared/lib/page-path/ensure-leading-slash'
import { getNextPathnameInfo } from '../../shared/lib/router/utils/get-next-pathname-info'
import { getHostname } from '../../shared/lib/get-hostname'
import { detectDomainLocale } from '../../shared/lib/i18n/detect-domain-locale'
import { MockedResponse } from './mock-request'
import {
  HMR_MESSAGE_SENT_TO_BROWSER,
  type AppIsrManifestMessage,
} from '../dev/hot-reloader-types'
import { normalizedAssetPrefix } from '../../shared/lib/normalized-asset-prefix'
import { NEXT_PATCH_SYMBOL } from './patch-fetch-symbol'
import type { ServerInitResult } from './render-server'
import { filterInternalHeaders } from './server-ipc/utils'
import {
  blockCrossSiteDEV,
  isRequestInsightsHmrAllowed,
} from './router-utils/block-cross-site-dev'
import { traceGlobals } from '../../trace/shared'
import { NoFallbackError } from '../../shared/lib/no-fallback-error.external'
import {
  RouterServerContextSymbol,
  routerServerGlobal,
} from './router-utils/router-server-context'
import {
  handleChromeDevtoolsWorkspaceRequest,
  isChromeDevtoolsWorkspaceUrl,
} from './chrome-devtools-workspace'
import { getNextConfigRuntime, type NextConfigComplete } from '../config-shared'
import { isCI } from '../ci-info'
import {
  completeRequestInsight,
  getRequestInsightsSnapshot,
  isRequestInsightsEnabled,
  recordRequestInsightMatchedRoute,
  recordRequestInsightSource,
  registerRequestInsightsExporter,
} from './trace/request-insights'
import {
  NEXT_HTML_REQUEST_ID_HEADER,
  NEXT_REQUEST_ID_HEADER,
} from '../../client/components/app-router-headers'
import { nanoid } from 'next/dist/compiled/nanoid'
import { filterInvalidDevRequestIdHeaders } from './dev-request-id'
import {
  resolveRequestInsightsIdentity,
  runWithRequestInsightsIdentity,
} from './trace/request-insights-identity'
import { waitForResponseToFinish } from '../app-render/wait-for-response'
import type { DevStartupActivity } from './trace/dev-activity'
import { getTracer } from './trace/tracer'
import { RouterSpan } from './trace/constants'

const debug = setupDebug('next:router-server:main')
const isNextFont = (pathname: string | null) =>
  pathname && /\/media\/[^/]+\.(woff|woff2|eot|ttf|otf)$/.test(pathname)

// ModuleBuildError can cross compiled module boundaries, so constructor
// identity is not reliable. Check its stable fields and string prefix instead.
function isModuleBuildError(error: unknown): boolean {
  if (!error || typeof error !== 'object') {
    return false
  }

  const maybeError = error as {
    code?: unknown
    constructor?: { name?: unknown }
    name?: unknown
  }
  const errorString = String(error)

  return (
    maybeError.name === 'ModuleBuildError' ||
    maybeError.code === 'ModuleBuildError' ||
    maybeError.constructor?.name === 'ModuleBuildError' ||
    errorString.startsWith('ModuleBuildError:') ||
    errorString.startsWith('Error [ModuleBuildError]:')
  )
}

function getErrorMessage(error: unknown): string {
  if (
    error &&
    typeof error === 'object' &&
    'message' in error &&
    typeof error.message === 'string'
  ) {
    return deobfuscateText(error.message)
  }

  return deobfuscateText(String(error))
}

export type RenderServer = Pick<
  typeof import('./render-server'),
  | 'initialize'
  | 'clearModuleContext'
  | 'propagateServerField'
  | 'getServerField'
>

export interface LazyRenderServerInstance {
  instance?: RenderServer
}

const requestHandlers: Record<string, WorkerRequestHandler> = {}

// IncrementalCache is also bundled into route modules. Share the registrations
// across those copies, but only retain indexes for the lifetime of their server.
/** @internal */
export class StaticRouteRegistry implements StaticRouteInvalidator {
  readonly indexes = new Set<Map<string, StaticRouteMeta>>()

  onSet(pathname: string) {
    const normalized = ensureLeadingSlash(pathname)
    const marker = normalized.indexOf('/$/')
    const scopedRoutePath = marker !== -1 ? normalized.slice(marker + 2) : null
    const denormalizedScopedPath =
      scopedRoutePath !== null ? denormalizePagePath(scopedRoutePath) : null
    for (const index of this.indexes) {
      index.delete(normalized)
      if (normalized === '/index') index.delete('/')
      if (scopedRoutePath !== null) {
        index.delete(scopedRoutePath)
        if (denormalizedScopedPath !== null) {
          index.delete(denormalizedScopedPath)
        }
      }
    }
  }

  onRevalidateTag(tags: string | string[]) {
    const tagList = Array.isArray(tags) ? tags : [tags]
    for (const index of this.indexes) {
      for (const [pathname, { cacheTags }] of index) {
        if (!cacheTags || tagList.some((tag) => cacheTags.has(tag))) {
          index.delete(pathname)
        }
      }
    }
  }
}

export async function initialize(opts: {
  dir: string
  port: number
  dev: boolean
  onDevServerCleanup: ((listener: () => Promise<void>) => void) | undefined
  onDevServerLockAcquired?: () => void
  server?: import('http').Server
  minimalMode?: boolean
  hostname?: string
  keepAliveTimeout?: number
  customServer?: boolean
  experimentalHttpsServer?: boolean
  serverFastRefresh?: boolean
  startServerSpan?: Span
  devStartup?: DevStartupActivity
  quiet?: boolean
}): Promise<ServerInitResult> {
  if (!process.env.NODE_ENV) {
    // @ts-ignore not readonly
    process.env.NODE_ENV = opts.dev ? 'development' : 'production'
  }

  // Capture the bundler before loading the config
  const bundlerBeforeConfig = opts.dev ? getBundlerFromEnv() : undefined

  let experimentalFeatures: ConfiguredExperimentalFeature[] = []
  const config = await loadConfig(
    opts.dev ? PHASE_DEVELOPMENT_SERVER : PHASE_PRODUCTION_SERVER,
    opts.dir,
    {
      silent: false,
      reportExperimentalFeatures(features) {
        experimentalFeatures = features.toSorted(({ key: a }, { key: b }) =>
          a.localeCompare(b)
        )
      },
    }
  )
  if (bundlerBeforeConfig !== undefined) {
    finalizeBundlerFromConfig(bundlerBeforeConfig)
  }
  // Set before workers fork so they inherit the opt-in.
  if (opts.dev && config.experimental.requestInsights) {
    process.env.__NEXT_REQUEST_INSIGHTS = 'true'
    registerRequestInsightsExporter()
    if (opts.devStartup) {
      const { beginDevActivity } =
        require('./trace/dev-activity') as typeof import('./trace/dev-activity')
      opts.devStartup.activity = beginDevActivity('start-dev-server', {
        attributes: opts.devStartup.attributes,
        startTime: opts.devStartup.startTime,
      })
    }
  } else {
    delete process.env.__NEXT_REQUEST_INSIGHTS
  }

  let compress: ReturnType<typeof setupCompression> | undefined

  if (config?.compress !== false) {
    compress = setupCompression()
  }

  function applyCompression(req: IncomingMessage, res: ServerResponse) {
    if (!compress) return
    // @ts-expect-error not express req/res
    compress(req, res, () => {})
    // On disconnect the middleware never ends its zlib stream.
    res.once('close', () => {
      if (!res.writableFinished) releaseCompressionStream(res)
    })
  }

  const fsChecker = await setupFsCheck({
    dev: opts.dev,
    dir: opts.dir,
    config,
    minimalMode: opts.minimalMode,
  })

  const { staticAssetIndex } = fsChecker
  const renderServer: LazyRenderServerInstance = {}

  let development:
    | {
        bundler: DevBundler
        service: DevBundlerService
        config: NextConfigComplete
      }
    | undefined = undefined

  let originalFetch = globalThis.fetch
  let hasVulnerabilityInsight: Promise<boolean> = Promise.resolve(false)

  if (opts.dev) {
    const { Telemetry } =
      require('../../telemetry/storage') as typeof import('../../telemetry/storage')

    const telemetry = new Telemetry({
      distDir: path.join(opts.dir, config.distDir),
    })
    traceGlobals.set('telemetry', telemetry)

    const { pagesDir, appDir } = findPagesDir(opts.dir)

    const { setupDevBundler } =
      require('./router-utils/setup-dev-bundler') as typeof import('./router-utils/setup-dev-bundler')

    const resetFetch = () => {
      globalThis.fetch = originalFetch
      ;(globalThis as Record<symbol, unknown>)[NEXT_PATCH_SYMBOL] = false
    }

    const setupDevBundlerSpan = opts.startServerSpan
      ? opts.startServerSpan.traceChild('setup-dev-bundler')
      : trace('setup-dev-bundler')
    const { beginDevActivity, withDevActivity } =
      require('./trace/dev-activity') as typeof import('./trace/dev-activity')
    const setupActivity = beginDevActivity('setup-dev-bundler', {
      parent: opts.devStartup?.activity,
    })

    // In development, it's always the complete config.
    let developmentConfig = config as NextConfigComplete

    // Check only development; production startup does not query advisories.
    if (
      developmentConfig.experimental.agentUpgrade === 'security' ||
      developmentConfig.experimental.agentUpgrade === 'latest' ||
      developmentConfig.experimental.agentUpgrade === 'experimental-future' ||
      process.env.__NEXT_AGENT_UPGRADE ||
      process.env.__NEXT_AGENT_UPGRADE_FORCE_DEVTOOLS_FOR_TESTING === '1'
    ) {
      const { nudgeUpgrade, getUpgradeContext, assessUpgrade } =
        require('../../lib/upgrade/nudge') as typeof import('../../lib/upgrade/nudge')
      const upgradeContext = getUpgradeContext(developmentConfig)
      const installedVersion = process.env.__NEXT_VERSION || 'unknown'
      const policy = upgradeContext.experimental.agentUpgrade
      const forced = process.env.__NEXT_AGENT_UPGRADE === policy
      const forceDevToolsForTesting =
        process.env.__NEXT_AGENT_UPGRADE_FORCE_DEVTOOLS_FOR_TESTING === '1'
      const assessment: ReturnType<typeof assessUpgrade> =
        isCI || forceDevToolsForTesting
          ? Promise.resolve(null)
          : assessUpgrade(
              opts.dir,
              upgradeContext,
              installedVersion,
              null,
              forced
            )
      hasVulnerabilityInsight = assessment.then(
        (result) => result?.kind === 'security' || forceDevToolsForTesting,
        (error) => {
          Log.warn(`Could not check the DevTools security insight: ${error}`)
          return false
        }
      )
      if (process.env.NEXT_PRIVATE_UPGRADE_PROMPT === '1' && process.send) {
        // The CLI shows the menu; keep serving instead of waiting for it.
        void Promise.allSettled([assessment]).then(([promptAssessment]) => {
          if (process.connected) {
            process.send!({
              nextUpgradeContext: upgradeContext,
              telemetryDisabled: process.env.NEXT_TELEMETRY_DISABLED,
              ...(promptAssessment.status === 'fulfilled'
                ? { nextUpgradeAssessment: promptAssessment.value }
                : {}),
            })
          }
        })
      } else {
        // CI skips the DevTools assessment, but agents still need the nudge.
        void nudgeUpgrade(
          opts.dir,
          upgradeContext,
          'dev',
          null,
          isCI || forceDevToolsForTesting ? null : assessment,
          {
            telemetry,
            onNudgeId: null,
          }
        ).catch((error) => {
          const { printAndExit } =
            require('./utils') as typeof import('./utils')
          const exitCode =
            error && typeof error === 'object'
              ? Reflect.get(error, 'exitCode')
              : undefined
          printAndExit(
            error instanceof Error ? error.message : String(error),
            typeof exitCode === 'number' ? exitCode : 1
          )
        })
      }
    }

    // Resolve the effective serverFastRefresh value.
    // Both default to enabled (true). CLI takes precedence over config.
    const cliServerFastRefresh = opts.serverFastRefresh
    const configServerFastRefresh =
      developmentConfig.experimental?.turbopackServerFastRefresh
    let effectiveServerFastRefresh: boolean | undefined
    if (
      cliServerFastRefresh !== undefined &&
      configServerFastRefresh !== undefined &&
      cliServerFastRefresh !== configServerFastRefresh
    ) {
      Log.warn(
        `The CLI flag "${cliServerFastRefresh === false ? '--no-server-fast-refresh' : '--server-fast-refresh'}" conflicts with "experimental.turbopackServerFastRefresh: ${configServerFastRefresh}" in your Next.js config. The CLI flag will take precedence.`
      )
      effectiveServerFastRefresh = cliServerFastRefresh
    } else {
      // Default to true when neither CLI nor config specifies a value.
      effectiveServerFastRefresh =
        cliServerFastRefresh ?? configServerFastRefresh ?? true
    }

    let developmentBundler = await withDevActivity(setupActivity, () =>
      setupDevBundlerSpan.traceAsyncFn(() =>
        setupDevBundler({
          // Passed here but the initialization of this object happens below, doing the initialization before the setupDev call breaks.
          renderServer,
          appDir,
          pagesDir,
          telemetry,
          fsChecker,
          dir: opts.dir,
          nextConfig: developmentConfig,
          isCustomServer: opts.customServer,
          turbo: !!process.env.TURBOPACK,
          port: opts.port,
          onDevServerCleanup: opts.onDevServerCleanup,
          onDevServerLockAcquired: opts.onDevServerLockAcquired,
          resetFetch,
          serverFastRefresh: effectiveServerFastRefresh,
          hasVulnerabilityInsight,
        })
      )
    )

    let devBundlerService = new DevBundlerService(
      developmentBundler,
      // The request handler is assigned below, this allows us to create a lazy
      // reference to it.
      (req, res) => {
        return requestHandlers[opts.dir](req, res)
      },
      Boolean(developmentConfig.experimental.requestInsights)
    )

    development = {
      bundler: developmentBundler,
      service: devBundlerService,
      config: developmentConfig,
    }
  }
  const devMemoryThresholdRestart =
    development?.config.experimental.devMemoryThresholdRestart !== false

  renderServer.instance =
    require('./render-server') as typeof import('./render-server')

  const requestHandlerInner: WorkerRequestHandler = async (req, res) => {
    // The dev wrapper filters before resolving the Request Insights identity.
    // Keep filtering here in production, including fast-path fallbacks.
    if (!opts.dev && !process.env.NEXT_PRIVATE_TEST_HEADERS) {
      filterInternalHeaders(req.headers)
    }

    addRequestMeta(req, 'relativeProjectDir', relativeProjectDir)
    const assetPrefix = getAssetPrefix()

    if (opts.dev && req.url) {
      const urlParts = req.url.split('?', 1)
      const pathname = removePathPrefix(urlParts[0] || '', config.basePath)

      if (pathname === REQUEST_INSIGHTS_DEV_ENDPOINT) {
        if (
          development &&
          blockCrossSiteDEV(
            req,
            res,
            development.config.allowedDevOrigins,
            opts.hostname
          )
        ) {
          return
        }

        res.setHeader('Content-Type', 'application/json; charset=utf-8')
        res.setHeader('Cache-Control', 'private, no-store')
        if (
          !config.experimental.requestInsights &&
          !isRequestInsightsEnabled()
        ) {
          res.statusCode = 404
          res.end(
            JSON.stringify({
              error:
                'Request Insights is not enabled. Set experimental.requestInsights = true and restart next dev.',
            })
          )
          return
        }

        res.statusCode = 200
        res.end(JSON.stringify(getRequestInsightsSnapshot()))
        return
      }
    }

    if (
      !opts.minimalMode &&
      config.i18n &&
      config.i18n.localeDetection !== false
    ) {
      const urlParts = (req.url || '').split('?', 1)
      let urlNoQuery = urlParts[0] || ''

      if (config.basePath) {
        urlNoQuery = removePathPrefix(urlNoQuery, config.basePath)
      }

      const pathnameInfo = getNextPathnameInfo(urlNoQuery, {
        nextConfig: config,
      })

      const domainLocale = detectDomainLocale(
        config.i18n.domains,
        getHostname({ hostname: urlNoQuery }, req.headers)
      )

      const defaultLocale =
        domainLocale?.defaultLocale || config.i18n.defaultLocale

      const { getLocaleRedirect } =
        require('../../shared/lib/i18n/get-locale-redirect') as typeof import('../../shared/lib/i18n/get-locale-redirect')

      const parsedUrl = parseUrlUtil((req.url || '')?.replace(/^\/+/, '/'))

      const redirect = getLocaleRedirect({
        defaultLocale,
        domainLocale,
        headers: req.headers,
        nextConfig: config,
        pathLocale: pathnameInfo.locale,
        urlParsed: {
          ...parsedUrl,
          pathname: pathnameInfo.locale
            ? `/${pathnameInfo.locale}${urlNoQuery}`
            : urlNoQuery,
        },
      })

      if (redirect) {
        res.setHeader('Location', redirect)
        res.statusCode = RedirectStatusCode.TemporaryRedirect
        res.end(redirect)
        return
      }
    }

    applyCompression(req, res)
    req.on('error', (_err) => {
      // TODO: log socket errors?
    })
    res.on('error', (_err) => {
      // TODO: log socket errors?
    })

    const invokedOutputs = new Set<string>()

    async function invokeRender(
      parsedUrl: NextUrlWithParsedQuery,
      invokePath: string,
      handleIndex: number,
      additionalRequestMeta?: RequestMeta
    ) {
      // invokeRender expects /api routes to not be locale prefixed
      // so normalize here before continuing
      if (
        config.i18n &&
        removePathPrefix(invokePath, config.basePath).startsWith(
          `/${getRequestMeta(req, 'locale')}/api`
        )
      ) {
        invokePath = fsChecker.handleLocale(
          removePathPrefix(invokePath, config.basePath)
        ).pathname
      }

      if (
        req.headers['x-nextjs-data'] &&
        fsChecker.getMiddlewareMatchers()?.length &&
        removePathPrefix(invokePath, config.basePath) === '/404'
      ) {
        res.setHeader('x-nextjs-matched-path', parsedUrl.pathname || '')
        res.statusCode = 404
        res.setHeader('content-type', 'application/json')
        res.end('{}')
        return null
      }

      if (!handlers) {
        throw new Error('Failed to initialize render server')
      }

      addRequestMeta(req, 'invokePath', invokePath)
      addRequestMeta(req, 'invokeQuery', parsedUrl.query)
      addRequestMeta(req, 'middlewareInvoke', false)

      for (const key in additionalRequestMeta || {}) {
        addRequestMeta(
          req,
          key as keyof RequestMeta,
          additionalRequestMeta![key as keyof RequestMeta]
        )
      }

      debug('invokeRender', req.url, req.headers)

      const render = async () => {
        const initResult =
          await renderServer?.instance?.initialize(renderServerOpts)
        let retrying = false
        try {
          await initResult?.requestHandler(req, res)
        } catch (err) {
          if (err instanceof NoFallbackError) {
            retrying = true
            await handleRequest(handleIndex + 1)
            return
          }
          throw err
        } finally {
          // A declined match can be replaced on retry. A 404/500 render, on
          // the other hand, does not replace the application route we matched.
          if (!retrying && opts.dev && isRequestInsightsEnabled()) {
            const route = additionalRequestMeta?.match?.definition.pathname
            const identity = getRequestMeta(req, 'requestInsightsIdentity')
            if (route && identity) {
              recordRequestInsightMatchedRoute(identity.requestId, route)
            }
          }
        }
      }

      // Only Request Insights in dev records the router-to-render handoff. The
      // request is already inside its identity scope, so the span gets its
      // request ID. `BaseServer.handleRequest` still starts its own root (see
      // `NextTracerImpl.trace`).
      const recordRenderHandoff =
        opts.dev && getRequestMeta(req, 'requestInsightsIdentity') !== undefined

      try {
        if (!recordRenderHandoff) {
          return await render()
        }
        return await getTracer().trace(
          RouterSpan.invokeRender,
          {
            spanName: 'route to render',
            localOnly: true,
            // A concrete path, not a route template, so not `next.route`.
            attributes: { 'http.url': invokePath },
          },
          render
        )
      } catch (e) {
        // If the client aborts before we can receive a response object (when
        // the headers are flushed), then we can early exit without further
        // processing.
        if (isAbortError(e)) {
          return
        }
        throw e
      }
    }

    const handleRequest = async (handleIndex: number) => {
      if (handleIndex > 5) {
        throw new Error(`Attempted to handle request too many times ${req.url}`)
      }

      // handle hot-reloader first
      if (development) {
        if (
          blockCrossSiteDEV(
            req,
            res,
            development.config.allowedDevOrigins,
            opts.hostname
          )
        ) {
          return
        }

        const origUrl = req.url || '/'

        // both the basePath and assetPrefix need to be stripped from the URL
        // so that the development bundler can find the correct file
        if (config.basePath && pathHasPrefix(origUrl, config.basePath)) {
          req.url = removePathPrefix(origUrl, config.basePath)
        } else if (assetPrefix && pathHasPrefix(origUrl, assetPrefix)) {
          req.url = removePathPrefix(origUrl, assetPrefix)
        }

        const parsedUrl = parseUrlUtil(req.url || '/')

        const hotReloaderResult = await development.bundler.hotReloader.run(
          req,
          res,
          parsedUrl
        )

        if (hotReloaderResult.finished) {
          return hotReloaderResult
        }

        req.url = origUrl
      }

      const {
        finished,
        parsedUrl,
        statusCode,
        resHeaders,
        bodyStream,
        matchedOutput,
      } = await resolveRoutes({
        req,
        res,
        isUpgradeReq: false,
        signal: signalFromNodeResponse(res),
        invokedOutputs,
      })

      if (res.closed || res.finished) {
        return
      }

      if (development && matchedOutput?.type === 'devVirtualFsItem') {
        const origUrl = req.url || '/'

        if (config.basePath && pathHasPrefix(origUrl, config.basePath)) {
          req.url = removePathPrefix(origUrl, config.basePath)
        } else if (assetPrefix && pathHasPrefix(origUrl, assetPrefix)) {
          req.url = removePathPrefix(origUrl, assetPrefix)
        }

        if (resHeaders !== null) {
          for (const key of Object.keys(resHeaders)) {
            res.setHeader(key, resHeaders[key])
          }
        }
        const result = await development.bundler.requestHandler(req, res)

        if (result.finished) {
          return
        }
        // TODO: throw invariant if we resolved to this but it wasn't handled?
        req.url = origUrl
      }

      debug('requestHandler!', req.url, {
        matchedOutput,
        statusCode,
        resHeaders,
        bodyStream: !!bodyStream,
        parsedUrl: {
          pathname: parsedUrl.pathname,
          query: parsedUrl.query,
        },
        finished,
      })

      // apply any response headers from routing
      if (resHeaders !== null) {
        for (const key of Object.keys(resHeaders)) {
          res.setHeader(key, resHeaders[key])
        }
      }

      // handle redirect
      if (!bodyStream && statusCode && statusCode > 300 && statusCode < 400) {
        const destination = url.format(parsedUrl)
        res.statusCode = statusCode
        res.setHeader('location', destination)

        if (statusCode === RedirectStatusCode.PermanentRedirect) {
          res.setHeader('Refresh', `0;url=${destination}`)
        }
        return res.end(destination)
      }

      // handle middleware body response
      if (bodyStream) {
        res.statusCode = statusCode || 200
        return await streamToNodeResponse(bodyStream, res)
      }

      if (finished && parsedUrl.protocol) {
        return await proxyRequest(
          req,
          res,
          parsedUrl,
          undefined,
          getRequestMeta(req, 'clonableBody')?.cloneBodyStream(),
          config.experimental.proxyTimeout
        )
      }

      if (matchedOutput?.fsPath && matchedOutput.itemPath) {
        if (
          opts.dev &&
          (fsChecker.appFiles.has(matchedOutput.itemPath) ||
            fsChecker.pageFiles.has(matchedOutput.itemPath))
        ) {
          res.statusCode = 500
          const message = `A conflicting public file and page file was found for path ${matchedOutput.itemPath} https://nextjs.org/docs/messages/conflicting-public-file-page`
          await invokeRender(parsedUrl, '/_error', handleIndex, {
            invokeStatus: 500,
            invokeError: new Error(message),
          })
          Log.error(message)
          return
        }

        if (
          !res.getHeader('cache-control') &&
          matchedOutput.type === 'nextStaticFolder'
        ) {
          if (matchedOutput.itemPath.startsWith('/service-worker/')) {
            res.setHeader('Cache-Control', 'public, max-age=0, must-revalidate')
            res.setHeader('Service-Worker-Allowed', config.basePath || '/')
          } else if (opts.dev && !isNextFont(parsedUrl.pathname)) {
            // Development assets stay revalidatable. `serveStatic` adds an
            // `ETag`, so the browser sends a conditional request and reuses the
            // stored body when the server answers `304`. This keeps the browser
            // from downloading every chunk again on each page load.
            res.setHeader('Cache-Control', 'no-cache, must-revalidate')
          } else {
            res.setHeader(
              'Cache-Control',
              'public, max-age=31536000, immutable'
            )
          }
        }
        if (!(req.method === 'GET' || req.method === 'HEAD')) {
          res.setHeader('Allow', ['GET', 'HEAD'])
          res.statusCode = 405
          return await invokeRender(parseUrlUtil('/405'), '/405', handleIndex, {
            invokeStatus: 405,
          })
        }

        try {
          if (config.experimental.requestInsights) {
            const requestInsightsIdentity = getRequestMeta(
              req,
              'requestInsightsIdentity'
            )
            if (requestInsightsIdentity) {
              recordRequestInsightSource(requestInsightsIdentity, 'asset')
            }
          }
          const serveFromDisk = () =>
            serveStatic(req, res, matchedOutput.itemPath, {
              root: matchedOutput.itemsRoot,
              etag: config.generateEtags,
            })
          if (staticAssetIndex !== undefined) {
            const lookupKey =
              matchedOutput.type === 'nextStaticFolder'
                ? `/_next/static${matchedOutput.itemPath}`
                : matchedOutput.type === 'publicFolder'
                  ? matchedOutput.itemPath
                  : undefined
            const asset = lookupKey && staticAssetIndex.get(lookupKey)
            if (lookupKey && asset) {
              const response = serveStaticAssetFast(req, res, asset, {
                hasCompression: Boolean(compress),
                preserveExistingHeaders: true,
                onErrorFallback: () => {
                  staticAssetIndex.delete(lookupKey)
                  return serveFromDisk()
                },
              })
              if (response !== false) return await response
            }
          }
          return await serveFromDisk()
        } catch (err: any) {
          /**
           * Hardcoded every possible error status code that could be thrown by "serveStatic" method
           * This is done by searching "this.error" inside "send" module's source code:
           * https://github.com/pillarjs/send/blob/master/index.js
           * https://github.com/pillarjs/send/blob/develop/index.js
           */
          const POSSIBLE_ERROR_CODE_FROM_SERVE_STATIC = new Set([
            // send module will throw 500 when header is already sent or fs.stat error happens
            // https://github.com/pillarjs/send/blob/53f0ab476145670a9bdd3dc722ab2fdc8d358fc6/index.js#L392
            // Note: we will use Next.js built-in 500 page to handle 500 errors
            // 500,

            // send module will throw 404 when file is missing
            // https://github.com/pillarjs/send/blob/53f0ab476145670a9bdd3dc722ab2fdc8d358fc6/index.js#L421
            // Note: we will use Next.js built-in 404 page to handle 404 errors
            // 404,

            // send module will throw 403 when redirecting to a directory without enabling directory listing
            // https://github.com/pillarjs/send/blob/53f0ab476145670a9bdd3dc722ab2fdc8d358fc6/index.js#L484
            // Note: Next.js throws a different error (without status code) for directory listing
            // 403,

            // send module will throw 400 when fails to normalize the path
            // https://github.com/pillarjs/send/blob/53f0ab476145670a9bdd3dc722ab2fdc8d358fc6/index.js#L520
            400,

            // send module will throw 412 with conditional GET request
            // https://github.com/pillarjs/send/blob/53f0ab476145670a9bdd3dc722ab2fdc8d358fc6/index.js#L632
            412,

            // send module will throw 416 when range is not satisfiable
            // https://github.com/pillarjs/send/blob/53f0ab476145670a9bdd3dc722ab2fdc8d358fc6/index.js#L669
            416,
          ])

          let validErrorStatus = POSSIBLE_ERROR_CODE_FROM_SERVE_STATIC.has(
            err.statusCode
          )

          // normalize non-allowed status codes
          if (!validErrorStatus) {
            err.statusCode = 400
          }

          if (typeof err.statusCode === 'number') {
            const invokePath = `/${err.statusCode}`
            const invokeStatus = err.statusCode
            res.statusCode = err.statusCode
            return await invokeRender(
              parseUrlUtil(invokePath),
              invokePath,
              handleIndex,
              {
                invokeStatus,
              }
            )
          }
          throw err
        }
      }

      if (matchedOutput) {
        invokedOutputs.add(matchedOutput.itemPath)

        // fsChecker preserves compilation errors from its dev ensure step so
        // the route remains matched. Log the compiler diagnostic, then render
        // the matched route as a 500 instead of falling through to a 404.
        if (matchedOutput.error && development) {
          development.bundler.logErrorWithOriginalStack(
            matchedOutput.error,
            matchedOutput.type === 'appFile' ? 'app-dir' : undefined
          )
        }

        return await invokeRender(
          parsedUrl,
          parsedUrl.pathname || '/',
          handleIndex,
          {
            invokeOutput: matchedOutput.itemPath,
            ...(matchedOutput.didMatchLocalePrefixedPath
              ? { didMatchLocalePrefixedPath: true }
              : undefined),
            ...(matchedOutput.error
              ? {
                  invokeStatus: 500,
                  invokeError: matchedOutput.error,
                }
              : undefined),
            // fsChecker owns the route match for filesystem requests. Forward
            // it so BaseServer does not need the removed matcher manager.
            ...(matchedOutput.route
              ? {
                  match: {
                    definition: matchedOutput.route,
                    params: matchedOutput.params,
                  },
                }
              : undefined),
          }
        )
      }

      // We want the original pathname without any basePath or proxy rewrites.
      if (development && isChromeDevtoolsWorkspaceUrl(req.url)) {
        await handleChromeDevtoolsWorkspaceRequest(res, opts, config)
        return
      }

      // 404 case
      res.setHeader(
        'Cache-Control',
        'private, no-cache, no-store, max-age=0, must-revalidate'
      )

      let realRequestPathname = parsedUrl.pathname ?? ''
      if (realRequestPathname) {
        if (config.basePath) {
          realRequestPathname = removePathPrefix(
            realRequestPathname,
            config.basePath
          )
        }
        if (assetPrefix) {
          realRequestPathname = removePathPrefix(
            realRequestPathname,
            assetPrefix
          )
        }
        if (config.i18n) {
          realRequestPathname = removePathPrefix(
            realRequestPathname,
            '/' + (getRequestMeta(req, 'locale') ?? '')
          )
        }
      }
      // For not found static assets, return plain text 404 instead of
      // full HTML 404 pages to save bandwidth.
      if (realRequestPathname.startsWith('/_next/static/')) {
        res.statusCode = 404
        res.setHeader('Content-Type', 'text/plain; charset=utf-8')
        res.end('Not Found')
        return null
      }

      // For subresource requests (e.g. images or fonts), return plain text
      // 404 instead of rendering the not-found route.
      if (
        (req.method === 'GET' || req.method === 'HEAD') &&
        isNonHtmlSecFetchDest(req.headers['sec-fetch-dest'])
      ) {
        res.statusCode = 404
        res.setHeader('Content-Type', 'text/plain; charset=utf-8')
        res.end('Not Found')
        return null
      }

      // Short-circuit favicon.ico serving so that the 404 page doesn't get built as favicon is requested by the browser when loading any route.
      if (opts.dev && !matchedOutput && parsedUrl.pathname === '/favicon.ico') {
        res.statusCode = 404
        res.end('')
        return null
      }

      const appNotFound = opts.dev
        ? development?.bundler?.serverFields.hasAppNotFound
        : await fsChecker.getItem(UNDERSCORE_NOT_FOUND_ROUTE)

      res.statusCode = 404

      if (appNotFound) {
        return await invokeRender(
          parsedUrl,
          UNDERSCORE_NOT_FOUND_ROUTE,
          handleIndex,
          {
            invokeStatus: 404,
          }
        )
      }

      await invokeRender(parsedUrl, '/404', handleIndex, {
        invokeStatus: 404,
      })
    }

    try {
      await handleRequest(0)
    } catch (err) {
      if (err instanceof InvalidGoProxyRequestError) {
        res.statusCode = 400
        res.end('Bad Request')
        return
      }
      try {
        let invokePath = '/500'
        let invokeStatus = '500'

        if (err instanceof DecodeError) {
          invokePath = '/400'
          invokeStatus = '400'
        } else if (isModuleBuildError(err)) {
          // Webpack compilation failures may bubble out of invokeRender. Log
          // the readable diagnostic without printing the wrapper stack again.
          Log.error(getErrorMessage(err))
        } else {
          console.error(err)
        }
        res.statusCode = Number(invokeStatus)
        return await invokeRender(parseUrlUtil(invokePath), invokePath, 0, {
          invokeStatus: res.statusCode,
        })
      } catch (err2) {
        console.error(err2)
      }
      res.statusCode = 500
      res.end('Internal Server Error')
    }
  }

  const requestHandlerImpl: WorkerRequestHandler = (req, res) => {
    if (tryServeProductionRequest) {
      const response = tryServeProductionRequest(req, res)
      if (response !== false) return response
    }
    if (!opts.dev) {
      return requestHandlerInner(req, res)
    }

    // Filter before resolving the server-owned request identity.
    if (!process.env.NEXT_PRIVATE_TEST_HEADERS) {
      filterInternalHeaders(req.headers)
    }
    if (req.url && isRequestInsightsEnabled()) {
      filterInvalidDevRequestIdHeaders(req.headers)
      const identity = resolveRequestInsightsIdentity({
        previousIdentity: getRequestMeta(req, 'requestInsightsIdentity'),
        requestIdHeader: req.headers[NEXT_REQUEST_ID_HEADER],
        htmlRequestIdHeader: req.headers[NEXT_HTML_REQUEST_ID_HEADER],
        url: req.url,
        createRequestId: nanoid,
      })
      addRequestMeta(req, 'requestInsightsIdentity', identity)
    }

    const identity = getRequestMeta(req, 'requestInsightsIdentity')
    if (!config.experimental.requestInsights) {
      return identity
        ? runWithRequestInsightsIdentity(identity, () =>
            requestHandlerInner(req, res)
          )
        : requestHandlerInner(req, res)
    }
    return (async () => {
      try {
        return await (identity
          ? runWithRequestInsightsIdentity(identity, () =>
              requestHandlerInner(req, res)
            )
          : requestHandlerInner(req, res))
      } finally {
        const completedIdentity = getRequestMeta(req, 'requestInsightsIdentity')
        if (completedIdentity) {
          void waitForResponseToFinish(res).then(() => {
            completeRequestInsight(completedIdentity)
          })
        }
      }
    })()
  }

  let tryServeProductionRequest:
    | ((req: IncomingMessage, res: ServerResponse) => false | Promise<unknown>)
    | undefined

  let requestHandler: WorkerRequestHandler = requestHandlerImpl
  if (config.experimental.testProxy) {
    // Intercept fetch and other testmode apis.
    const { wrapRequestHandlerWorker, interceptTestApis } =
      // eslint-disable-next-line @next/internal/typechecked-require -- experimental/testmode is not built ins next/dist/esm
      require('next/dist/experimental/testmode/server') as typeof import('../../experimental/testmode/server')
    requestHandler = wrapRequestHandlerWorker(requestHandler)
    interceptTestApis()
    // We treat the intercepted fetch as "original" fetch that should be reset to during HMR.
    originalFetch = globalThis.fetch
  }
  requestHandlers[opts.dir] = requestHandler

  const renderServerOpts: Parameters<RenderServer['initialize']>[0] = {
    port: opts.port,
    dir: opts.dir,
    hostname: opts.hostname,
    minimalMode: opts.minimalMode,
    dev: !!opts.dev,
    server: opts.server,
    serverFields: {
      ...(development?.bundler?.serverFields || {}),
      setIsrStatus: development?.service?.setIsrStatus.bind(
        development?.service
      ),
    } satisfies ServerFields,
    experimentalTestProxy: !!config.experimental.testProxy,
    experimentalHttpsServer: !!opts.experimentalHttpsServer,
    bundlerService: development?.service,
    startServerSpan: opts.startServerSpan,
    quiet: opts.quiet,
    onDevServerCleanup: opts.onDevServerCleanup,
    distDir: config.distDir,
    experimentalFeatures,
    cacheComponents: config.cacheComponents,
    partialPrefetching: config.partialPrefetching,
    devMemoryThresholdRestart,
  }
  renderServerOpts.serverFields.routerServerHandler = requestHandlerImpl

  // pre-initialize workers
  const handlers = await renderServer.instance.initialize(renderServerOpts)
  const getAssetPrefix = () => handlers.server.getAssetPrefix()

  // this must come after initialize of render server since it's
  // using initialized methods
  if (!routerServerGlobal[RouterServerContextSymbol]) {
    routerServerGlobal[RouterServerContextSymbol] = {}
  }
  const relativeProjectDir = path.relative(process.cwd(), opts.dir)

  let staticRoutes: Map<string, StaticRouteMeta> | undefined

  routerServerGlobal[RouterServerContextSymbol][relativeProjectDir] = {
    nextConfig: getNextConfigRuntime(config),
    getAssetPrefix,
    hostname: handlers.server.hostname,
    revalidate: (revalidateOpts) => {
      if (staticRoutes) {
        const target = ensureLeadingSlash(revalidateOpts.urlPath.split('?')[0])
        staticRoutes.delete(target)
        if (target === '/index') staticRoutes.delete('/')
      }
      return handlers.server.revalidate(revalidateOpts)
    },
    render404: handlers.server.render404.bind(handlers.server),
    experimentalTestProxy: renderServerOpts.experimentalTestProxy,
    logErrorWithOriginalStack: opts.dev
      ? handlers.server.logErrorWithOriginalStack.bind(handlers.server)
      : (err: unknown) => !opts.quiet && Log.error(err),
    setCacheStatus: config.cacheComponents
      ? development?.service?.setCacheStatus.bind(development?.service)
      : undefined,
    setIsrStatus: development?.service?.setIsrStatus.bind(development?.service),
    setReactDebugChannel: development?.config.experimental.reactDebugChannel
      ? development?.service?.setReactDebugChannel.bind(development?.service)
      : undefined,
    sendErrorsToBrowser: development?.service?.sendErrorsToBrowser.bind(
      development?.service
    ),
    isWrappedByNextServer: true,
  }

  // Only bypass resolveRoutes when no routing rule can affect the result.
  if (
    !opts.dev &&
    !opts.minimalMode &&
    config.useFileSystemPublicRoutes !== false &&
    !config.i18n &&
    !config.basePath &&
    !config.trailingSlash &&
    !config.experimental.testProxy &&
    !fsChecker.getMiddlewareMatchers()?.length &&
    fsChecker.headers.length === 0 &&
    fsChecker.onMatchHeaders.length === 0 &&
    fsChecker.rewrites.beforeFiles.length === 0 &&
    fsChecker.rewrites.afterFiles.length === 0 &&
    fsChecker.rewrites.fallback.length === 0 &&
    fsChecker.redirects.every((redirect) => redirect.internal)
  ) {
    try {
      const distDir = path.join(opts.dir, config.distDir)
      const prerenderManifest = loadManifest<PrerenderManifest>(
        path.join(distDir, PRERENDER_MANIFEST)
      )
      const { invokeRouteModule, onClose } =
        await handlers.server.getRouterServerHelpers()
      const matchRoute = createProductionRouteMatcher(fsChecker)
      const hostname = handlers.server.hostname || opts.hostname || 'localhost'
      const fetchHostname = formatHostname(hostname)
      const allowTestHeaders = Boolean(process.env.NEXT_PRIVATE_TEST_HEADERS)
      const tracer = getTracer()
      const trustHostHeader = config.experimental.trustHostHeader
      const defaultPortStr = opts.port ? String(opts.port) : undefined
      const httpInitOrigin =
        fetchHostname && opts.port
          ? `http://${fetchHostname}:${opts.port}`
          : undefined
      const httpsInitOrigin =
        fetchHostname && opts.port
          ? `https://${fetchHostname}:${opts.port}`
          : undefined

      const deploymentId = config.experimental.runtimeServerDeploymentId
        ? process.env.NEXT_DEPLOYMENT_ID
        : config.deploymentId
      const staticRouteResolveOpts: ResolveStaticRouteOptions = {
        validateRSCRequestHeaders:
          config.experimental.validateRSCRequestHeaders !== false,
        cacheComponents: Boolean(config.cacheComponents),
        exposeTestingApiInProductionBuild: Boolean(
          config.experimental.exposeTestingApiInProductionBuild
        ),
        htmlLimitedBots: config.htmlLimitedBots,
      }

      if (
        config.cacheMaxMemorySize !== 0 &&
        !config.cacheHandler &&
        !Object.values(config.cacheHandlers ?? {}).some(Boolean)
      ) {
        const index = buildProductionStaticRouteIndex({
          serverDir: path.join(distDir, 'server'),
          prerenderRoutes: prerenderManifest.routes,
          generateEtags: config.generateEtags !== false,
          poweredByHeader: config.poweredByHeader !== false,
          cacheComponents: Boolean(config.cacheComponents),
          deploymentId: deploymentId || undefined,
        })
        // A prerendered pathname is only a shortcut for the route that owns
        // it. Validate once, not on every file hit.
        for (const pathname of index.keys()) {
          const match = matchRoute(pathname)
          if (
            !match ||
            !isRouteCacheOwner(
              pathname,
              getResponseCacheOwner(match.definition),
              prerenderManifest.routes[pathname]
            )
          ) {
            index.delete(pathname)
          }
        }
        if (index.size) {
          staticRoutes = index
          const shared = globalThis as typeof globalThis & {
            [STATIC_ROUTE_INVALIDATOR_SYMBOL]?: StaticRouteRegistry
          }
          const invalidator = (shared[STATIC_ROUTE_INVALIDATOR_SYMBOL] ??=
            new StaticRouteRegistry())
          invalidator.indexes.add(index)
          onClose(async () => {
            invalidator.indexes.delete(index)
          })
        }
      }

      const isCleanDirectPathname = (pathname: string) =>
        pathname.startsWith('/') &&
        pathname !== '/index' &&
        !pathname.includes('..') &&
        !pathname.includes('/.') &&
        !pathname.includes('\\') &&
        !pathname.includes('#') &&
        !pathname.includes('\0') &&
        !pathname.includes('?') &&
        !pathname.includes('//') &&
        (pathname === '/' || !pathname.endsWith('/')) &&
        !(fsChecker.hasLegacyStaticDir && pathname.startsWith('/static/'))

      let unsafeStaticAssetKeys: Set<string> | undefined
      if (staticAssetIndex) {
        for (const pathname of staticAssetIndex.keys()) {
          if (!isCleanDirectPathname(pathname)) {
            ;(unsafeStaticAssetKeys ??= new Set()).add(pathname)
          }
        }
      }

      let unsafeStaticRouteKeys: Set<string> | undefined
      if (staticRoutes) {
        for (const pathname of staticRoutes.keys()) {
          if (
            !isCleanDirectPathname(pathname) ||
            pathname.startsWith('/_') ||
            pathname.includes('%') ||
            staticAssetIndex?.has(pathname)
          ) {
            ;(unsafeStaticRouteKeys ??= new Set()).add(pathname)
          }
        }
      }

      const staticAssetDeliveryOptions = {
        applyCompression: compress ? applyCompression : undefined,
        onErrorFallback: (
          req: IncomingMessage,
          res: ServerResponse,
          pathname?: string
        ) => {
          if (pathname !== undefined) {
            staticAssetIndex?.delete(pathname)
          }
          return requestHandlerInner(req, res)
        },
      }

      const staticRouteDeliveryOptions = {
        applyCompression: compress ? applyCompression : undefined,
        onErrorFallback: (
          req: IncomingMessage,
          res: ServerResponse,
          pathname?: string
        ) => {
          if (pathname !== undefined) {
            staticRoutes?.delete(pathname)
          }
          return requestHandlerInner(req, res)
        },
      }

      const directStaticAppRoutes = new Map<string, RouteMatch>()
      for (const pathname of fsChecker.appFiles) {
        if (
          !isCleanDirectPathname(pathname) ||
          pathname.includes('%') ||
          pathname.includes('[') ||
          pathname.startsWith('/_') ||
          staticAssetIndex?.has(pathname) ||
          staticRoutes?.has(pathname)
        ) {
          continue
        }
        const match = matchRoute(pathname)
        if (!match || match.params !== undefined) continue
        const { definition } = match
        if (
          definition.kind !== RouteKind.APP_ROUTE ||
          !definition.filename.endsWith('.js') ||
          fsChecker.edgeFunctions.has(definition.page) ||
          fsChecker.edgeFunctions.has(definition.pathname) ||
          prerenderManifest.routes[pathname] ||
          prerenderManifest.routes[definition.pathname] ||
          prerenderManifest.dynamicRoutes[definition.pathname]
        ) {
          continue
        }
        directStaticAppRoutes.set(pathname, match)
      }

      const invokeDirectAppRoute = (
        req: IncomingMessage,
        res: ServerResponse,
        pathname: string,
        match: RouteMatch,
        params: RouteMatch['params']
      ) => {
        const { headers } = req
        if (!allowTestHeaders) filterInternalHeaders(headers)
        const forwardedProto = headers['x-forwarded-proto']
        const isHttps = forwardedProto
          ? forwardedProto === 'https'
          : Boolean(
              (req.socket as { encrypted?: boolean } | undefined)?.encrypted
            )
        if (headers['x-forwarded-host'] === undefined) {
          headers['x-forwarded-host'] = headers.host ?? hostname
        }
        if (headers['x-forwarded-port'] === undefined) {
          headers['x-forwarded-port'] =
            defaultPortStr ?? (isHttps ? '443' : '80')
        }
        if (forwardedProto === undefined) {
          headers['x-forwarded-proto'] = isHttps ? 'https' : 'http'
        }
        if (headers['x-forwarded-for'] === undefined) {
          headers['x-forwarded-for'] = req.socket?.remoteAddress
        }
        const initProtocol = headers['x-forwarded-proto']?.includes('https')
          ? 'https'
          : 'http'
        const initOrigin =
          initProtocol === 'https' ? httpsInitOrigin : httpInitOrigin
        const initURL = initOrigin
          ? `${initOrigin}${req.url}`
          : trustHostHeader
            ? `https://${headers.host || 'localhost'}${req.url}`
            : req.url || ''
        // `distDir` must be passed like `NextNodeServer` does so relocated
        // build outputs (e.g. Nx `outputPath`) resolve manifests from runtime.
        return invokeRouteModule(match.definition.filename, req, res, {
          relativeProjectDir,
          distDir,
          initProtocol,
          initURL,
          invokePath: pathname,
          match,
          params,
          applyCompression: compress ? applyCompression : undefined,
        })
      }

      tryServeProductionRequest = (req, res) => {
        const rawUrl = req.url
        if (!rawUrl || tracer.isTracingActive()) {
          return false
        }

        if (
          staticAssetIndex !== undefined &&
          (unsafeStaticAssetKeys === undefined ||
            !unsafeStaticAssetKeys.has(rawUrl))
        ) {
          const directAsset = staticAssetIndex.get(rawUrl)
          if (directAsset !== undefined) {
            return serveStaticAssetFast(
              req,
              res,
              directAsset,
              staticAssetDeliveryOptions
            )
          }
        }

        const directAppMatch = directStaticAppRoutes.get(rawUrl)
        if (directAppMatch !== undefined) {
          const { headers } = req
          if (
            headers['x-nextjs-data'] !== undefined ||
            headers.rsc !== undefined ||
            headers['next-action'] !== undefined ||
            headers['x-middleware-subrequest'] !== undefined
          ) {
            return false
          }
          return invokeDirectAppRoute(
            req,
            res,
            rawUrl,
            directAppMatch,
            undefined
          )
        }

        if (
          staticRoutes !== undefined &&
          (unsafeStaticRouteKeys === undefined ||
            !unsafeStaticRouteKeys.has(rawUrl))
        ) {
          const directPrerender = staticRoutes.get(rawUrl)
          if (directPrerender !== undefined) {
            const staticFile = resolveStaticRouteFile(
              req,
              directPrerender,
              undefined,
              staticRouteResolveOpts
            )
            if (staticFile) {
              return serveStaticRouteFast(
                req,
                res,
                staticFile,
                staticRouteDeliveryOptions
              )
            }
            return false
          }
        }

        if (
          !rawUrl.startsWith('/') ||
          rawUrl.includes('..') ||
          rawUrl.includes('/.') ||
          rawUrl.includes('\\') ||
          rawUrl.includes('#') ||
          rawUrl.includes('\0')
        ) {
          return false
        }

        const queryStart = rawUrl.indexOf('?')
        const pathname =
          queryStart === -1 ? rawUrl : rawUrl.slice(0, queryStart)
        if (
          pathname === '/index' ||
          pathname.includes('//') ||
          (pathname !== '/' && pathname.endsWith('/')) ||
          (fsChecker.hasLegacyStaticDir && pathname.startsWith('/static/'))
        ) {
          return false
        }

        const asset = staticAssetIndex?.get(pathname)
        if (asset && staticAssetIndex) {
          return serveStaticAssetFast(
            req,
            res,
            asset,
            staticAssetDeliveryOptions
          )
        }
        if (pathname.startsWith('/_') || pathname.includes('%')) {
          return false
        }

        const prerender = staticRoutes?.get(pathname)
        if (prerender && staticRoutes) {
          const staticFile = resolveStaticRouteFile(
            req,
            prerender,
            queryStart === -1 ? undefined : rawUrl.slice(queryStart + 1),
            staticRouteResolveOpts
          )
          if (staticFile) {
            return serveStaticRouteFast(
              req,
              res,
              staticFile,
              staticRouteDeliveryOptions
            )
          }
          // Fall through on a static route mismatch (e.g. RSC 307 redirect,
          // unknown segment 404, draft mode, or revalidation) without probing
          // dynamic App Routes below.
          return false
        }

        const { headers } = req
        if (
          headers['x-nextjs-data'] !== undefined ||
          headers.rsc !== undefined ||
          headers['next-action'] !== undefined ||
          headers['x-middleware-subrequest'] !== undefined ||
          pathname.includes('[')
        ) {
          return false
        }

        // Choose the winner before deciding whether it can bypass the render
        // server. A page or an Edge route must still shadow a catch-all handler.
        const match = matchRoute(pathname)
        if (!match) return false
        const { definition, params } = match
        if (
          definition.kind !== RouteKind.APP_ROUTE ||
          !definition.filename.endsWith('.js') ||
          fsChecker.edgeFunctions.has(definition.page) ||
          fsChecker.edgeFunctions.has(definition.pathname) ||
          prerenderManifest.routes[pathname] ||
          prerenderManifest.routes[definition.pathname] ||
          prerenderManifest.dynamicRoutes[definition.pathname]
        ) {
          return false
        }

        return invokeDirectAppRoute(req, res, pathname, match, params)
      }
    } catch (error) {
      debug('Unable to initialize direct routing, using resolveRoutes', error)
    }
  }

  const logError = async (err: Error | undefined) => {
    Log.error('uncaughtException: ', err)
  }

  process.on('uncaughtException', logError)

  // The render server may run in the same process and have already registered
  // the unhandled rejection listener, in which case we must not register
  // another one, to avoid logging unhandled rejections multiple times.
  if (!isUnhandledRejectionListenerRegistered()) {
    registerUnhandledRejectionListener()
  }

  const resolveRoutes = getResolveRoutes(
    fsChecker,
    config,
    getAssetPrefix,
    opts,
    renderServer.instance,
    renderServerOpts,
    development?.bundler?.ensureMiddleware
  )

  const upgradeHandler: WorkerUpgradeHandler = async (req, socket, head) => {
    try {
      req.on('error', (_err) => {
        // TODO: log socket errors?
        // console.error(_err);
      })
      socket.on('error', (_err) => {
        // TODO: log socket errors?
        // console.error(_err);
      })

      if (opts.dev && development && req.url) {
        if (
          blockCrossSiteDEV(
            req,
            socket,
            development.config.allowedDevOrigins,
            opts.hostname
          )
        ) {
          return
        }
        const { basePath } = config
        const assetPrefix = getAssetPrefix()

        let hmrPrefix = basePath

        // assetPrefix overrides basePath for HMR path
        if (assetPrefix) {
          hmrPrefix = normalizedAssetPrefix(assetPrefix)

          if (URL.canParse(hmrPrefix)) {
            // remove trailing slash from pathname
            // return empty string if pathname is '/'
            // to avoid conflicts with '/_next' below
            hmrPrefix = new URL(hmrPrefix).pathname.replace(/\/$/, '')
          }
        }

        const hmrPath = ensureLeadingSlash(`${hmrPrefix}/_next/hmr`)
        const isHMRRequest = req.url.startsWith(hmrPath)

        // only handle HMR requests if the basePath in the request
        // matches the basePath for the handler responding to the request
        if (isHMRRequest) {
          return development.bundler.hotReloader.onHMR(
            req,
            socket,
            head,
            (client, { isLegacyClient }) => {
              if (isLegacyClient) {
                // Only send the ISR manifest to legacy clients, i.e. Pages
                // Router clients, or App Router clients that have Cache
                // Components disabled. The ISR manifest is only used to inform
                // the static indicator, which currently does not provide useful
                // information if Cache Components is enabled due to its binary
                // nature (i.e. it does not support showing info for partially
                // static pages).
                client.send(
                  JSON.stringify({
                    type: HMR_MESSAGE_SENT_TO_BROWSER.ISR_MANIFEST,
                    data: development.service?.appIsrManifest || {},
                  } satisfies AppIsrManifestMessage)
                )
              }
            },
            isRequestInsightsEnabled() &&
              isRequestInsightsHmrAllowed(
                req,
                hmrPath,
                development.config.allowedDevOrigins,
                opts.hostname
              )
          )
        }
      }

      const res = new MockedResponse({
        resWriter: () => {
          throw new Error(
            'Invariant: did not expect response writer to be written to for upgrade request'
          )
        },
      })
      const { finished, matchedOutput, parsedUrl, statusCode } =
        await resolveRoutes({
          req,
          res,
          isUpgradeReq: true,
          signal: signalFromNodeResponse(socket),
        })

      // TODO: allow upgrade requests to pages/app paths?
      // this was not previously supported
      if (matchedOutput) {
        return socket.end()
      }

      if (finished && parsedUrl.protocol) {
        if (!statusCode) {
          return await proxyRequest(req, socket, parsedUrl, head)
        }

        return socket.end()
      }

      // If there's no matched output, we don't handle the request as user's
      // custom WS server may be listening on the same path.
    } catch (err) {
      console.error('Error handling upgrade request', err)
      socket.end()
    }
  }

  return {
    requestHandler,
    upgradeHandler,
    server: handlers.server,
    closeUpgraded() {
      development?.bundler?.hotReloader?.close()
    },
    distDir: config.distDir,
    experimentalFeatures,
    cacheComponents: config.cacheComponents,
    partialPrefetching: config.partialPrefetching,
    mcpServer: development?.config.mcpServer,
    agentRules: config.agentRules,
    agentFeedback: config.agentFeedback,
    agentUpgrade: development
      ? development.config.experimental.agentUpgrade !== false
      : undefined,
    devMemoryThresholdRestart,
    getSwitchyardRouteTable: () => {
      const { collectSwitchyardRouteTable } =
        require('./switchyard-route-table') as typeof import('./switchyard-route-table')
      return collectSwitchyardRouteTable({
        dir: opts.dir,
        config,
        fsChecker,
      })
    },
  }
}
