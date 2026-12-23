// this must come first as it includes require hooks
import type { WorkerRequestHandler, WorkerUpgradeHandler } from './types'
import type { DevBundler, ServerFields } from './router-utils/setup-dev-bundler'
import type { NextUrlWithParsedQuery, RequestMeta } from '../request-meta'

// This is required before other imports to ensure the require hook is setup.
import '../node-environment'
import '../require-hook'

import url from 'url'
import path from 'path'
import type { TLSSocket } from 'tls'
import { formatHostname } from './format-hostname'
import loadConfig, { type ConfiguredExperimentalFeature } from '../config'
import { finalizeBundlerFromConfig, getBundlerFromEnv } from '../../lib/bundler'
import {
  buildProductionStaticAssetIndex,
  buildProductionStaticRouteIndex,
  canServeStaticAssetFast,
  canServeStaticRouteFast,
  serveStatic,
  serveStaticAssetFast,
  serveStaticRouteFast,
  STATIC_ROUTE_INVALIDATOR_SYMBOL,
  type StaticAssetMeta,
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
  PHASE_DEVELOPMENT_SERVER,
  REQUEST_INSIGHTS_DEV_ENDPOINT,
  UNDERSCORE_NOT_FOUND_ROUTE,
} from '../../shared/lib/constants'
import { RedirectStatusCode } from '../../client/components/redirect-status-code'
import { DevBundlerService } from './dev-bundler-service'
import { type Span, trace } from '../../trace'
import { ensureLeadingSlash } from '../../shared/lib/page-path/ensure-leading-slash'
import { getNextPathnameInfo } from '../../shared/lib/router/utils/get-next-pathname-info'
import { isInterceptionRouteRewrite } from '../../lib/is-interception-route-rewrite'
import type { Rewrite } from '../../lib/load-custom-routes'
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
import { blockCrossSiteDEV } from './router-utils/block-cross-site-dev'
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
} from './trace/request-insights'
import {
  NEXT_HTML_REQUEST_ID_HEADER,
  NEXT_REQUEST_ID_HEADER,
} from '../../client/components/app-router-headers'
import { nanoid } from 'next/dist/compiled/nanoid'
import { filterInvalidDevRequestIdHeaders } from './dev-request-id'
import { resolveRequestInsightsIdentity } from './trace/request-insights-identity'
import { waitForResponseToFinish } from '../app-render/wait-for-response'
import { getTracer } from './trace/tracer'
import { AwaiterOnce } from '../after/awaiter'
import { getBuiltinRequestContext } from '../after/builtin-request-context'
import type { WaitUntil } from '../after/builtin-request-context'
import {
  APP_PATHS_MANIFEST,
  APP_PATH_ROUTES_MANIFEST,
  MIDDLEWARE_MANIFEST,
  PRERENDER_MANIFEST,
  ROUTES_MANIFEST,
} from '../../shared/lib/constants'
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

  let compress: ReturnType<typeof setupCompression> | undefined

  if (config?.compress !== false) {
    compress = setupCompression()
  }

  const fsChecker = await setupFsCheck({
    dev: opts.dev,
    dir: opts.dir,
    config,
    minimalMode: opts.minimalMode,
  })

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

    let developmentBundler = await setupDevBundlerSpan.traceAsyncFn(() =>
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
    addRequestMeta(req, 'relativeProjectDir', relativeProjectDir)
    const assetPrefix = getAssetPrefix()

    // internal headers should not be honored by the request handler
    if (!process.env.NEXT_PRIVATE_TEST_HEADERS) {
      filterInternalHeaders(req.headers)
    }

    if (opts.dev && req.url) {
      if (config.experimental.requestInsights) {
        process.env.__NEXT_REQUEST_INSIGHTS = 'true'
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

    if (compress) {
      // @ts-expect-error not express req/res
      compress(req, res, () => {})

      // On client disconnect the middleware never ends its zlib stream, which
      // then leaks past GC. See `releaseCompressionStream`.
      res.once('close', () => {
        if (res.writableFinished) return

        releaseCompressionStream(res)
      })
    }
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

      try {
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
        return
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
          if (staticAssetIndex !== undefined) {
            const lookupKey =
              matchedOutput.type === 'nextStaticFolder'
                ? `/_next/static${matchedOutput.itemPath}`
                : matchedOutput.type === 'publicFolder'
                  ? matchedOutput.itemPath
                  : undefined
            const fastAsset =
              lookupKey !== undefined
                ? staticAssetIndex.get(lookupKey)
                : undefined
            if (fastAsset !== undefined) {
              const fastResult = serveStaticAssetFast(req, res, fastAsset, {
                hasCompression: Boolean(compress),
                preserveExistingHeaders: true,
                onErrorFallback: () => {
                  staticAssetIndex.delete(lookupKey!)
                  return serveStatic(req, res, matchedOutput.itemPath, {
                    root: matchedOutput.itemsRoot,
                    // Ensures that etags are not generated for static files when disabled.
                    etag: config.generateEtags,
                  })
                },
              })
              if (fastResult !== false) {
                return await fastResult
              }
            }
          }
          return await serveStatic(req, res, matchedOutput.itemPath, {
            root: matchedOutput.itemsRoot,
            // Ensures that etags are not generated for static files when disabled.
            etag: config.generateEtags,
          })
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
    if (fastAppRouteHandler !== undefined) {
      const fast = fastAppRouteHandler(req, res)
      if (fast !== false) {
        return fast
      }
    }
    if (opts.dev && config.experimental.requestInsights) {
      return (async () => {
        try {
          return await requestHandlerInner(req, res)
        } finally {
          const identity = getRequestMeta(req, 'requestInsightsIdentity')
          if (identity) {
            void waitForResponseToFinish(res).then(() => {
              completeRequestInsight(identity)
            })
          }
        }
      })()
    }
    return requestHandlerInner(req, res)
  }

  let fastAppRouteHandler:
    | ((
        req: import('http').IncomingMessage,
        res: import('http').ServerResponse
      ) => false | Promise<unknown>)
    | undefined

  const staticAssetIndex: Map<string, StaticAssetMeta> | undefined =
    !opts.dev && !opts.minimalMode
      ? buildProductionStaticAssetIndex({
          publicDir: path.join(opts.dir, 'public'),
          nextStaticDir: path.join(opts.dir, config.distDir, 'static'),
          generateEtags: config.generateEtags !== false,
          basePath: config.basePath || '',
        })
      : undefined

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

  let fastStaticRoutes: Map<string, StaticRouteMeta> | undefined
  let fastAwaiter: AwaiterOnce | undefined
  const boundRevalidate = handlers.server.revalidate.bind(handlers.server)
  const boundClose = handlers.server.close.bind(handlers.server)
  handlers.server.close = async () => {
    await Promise.allSettled([boundClose(), fastAwaiter?.awaiting()])
  }

  routerServerGlobal[RouterServerContextSymbol][relativeProjectDir] = {
    nextConfig: getNextConfigRuntime(config),
    getAssetPrefix,
    hostname: handlers.server.hostname,
    revalidate: (revalidateOpts) => {
      if (fastStaticRoutes && revalidateOpts?.urlPath) {
        const cleanPath = revalidateOpts.urlPath.split('?')[0]
        fastStaticRoutes.delete(cleanPath)
      }
      return boundRevalidate(revalidateOpts)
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
  }

  // Production direct App-Route fast path: when there is no middleware, i18n,
  // basePath, trailingSlash, or custom headers/redirects/rewrites, dispatch
  // clean non-ISR App Route requests directly to their compiled route handler,
  // skipping resolve-routes / render-server / base-server overhead.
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
    fsChecker.redirects.every((r) => Boolean(r.internal))
  ) {
    try {
      const fsSync = require('node:fs') as typeof import('node:fs')
      const distDirPath = path.join(opts.dir, config.distDir)
      const serverDirPath = path.join(distDirPath, 'server')
      const appPathsManifestPath = path.join(serverDirPath, APP_PATHS_MANIFEST)
      const appRoutesManifestPath = path.join(
        distDirPath,
        APP_PATH_ROUTES_MANIFEST
      )
      const routesManifestPath = path.join(distDirPath, ROUTES_MANIFEST)
      const prerenderManifestPath = path.join(distDirPath, PRERENDER_MANIFEST)
      const middlewareManifestPath = path.join(
        serverDirPath,
        MIDDLEWARE_MANIFEST
      )

      if (fsSync.existsSync(routesManifestPath)) {
        const appPathsManifest = fsSync.existsSync(appPathsManifestPath)
          ? (JSON.parse(
              fsSync.readFileSync(appPathsManifestPath, 'utf8')
            ) as Record<string, string>)
          : {}
        const appRoutesManifest = fsSync.existsSync(appRoutesManifestPath)
          ? (JSON.parse(
              fsSync.readFileSync(appRoutesManifestPath, 'utf8')
            ) as Record<string, string>)
          : {}
        const hasLegacyStaticDir = fsSync.existsSync(
          path.join(opts.dir, 'static')
        )
        const routesManifest = JSON.parse(
          fsSync.readFileSync(routesManifestPath, 'utf8')
        ) as {
          dynamicRoutes?: Array<{
            page: string
            regex: string
            namedRegex?: string
            routeKeys?: Record<string, string>
          }>
          rewrites?: {
            beforeFiles?: Array<Rewrite & { regex: string }>
          }
        }
        const interceptionRoutePatterns = (
          routesManifest.rewrites?.beforeFiles ?? []
        )
          .filter(isInterceptionRouteRewrite)
          .map((rewrite) => new RegExp(rewrite.regex))
        const prerenderManifest = fsSync.existsSync(prerenderManifestPath)
          ? (JSON.parse(fsSync.readFileSync(prerenderManifestPath, 'utf8')) as {
              routes?: Record<string, any>
              dynamicRoutes?: Record<string, unknown>
            })
          : {}
        const prerenderedRoutes = prerenderManifest.routes || {}
        const prerenderedDynamic = prerenderManifest.dynamicRoutes || {}
        const middlewareManifest = fsSync.existsSync(middlewareManifestPath)
          ? (JSON.parse(
              fsSync.readFileSync(middlewareManifestPath, 'utf8')
            ) as {
              functions?: Record<string, unknown>
            })
          : {}
        const edgeFunctions = new Set<string>(
          Object.keys(middlewareManifest.functions || {})
        )

        // Build Nitro-style pre-indexed static route table for immutable
        // build-time prerendered App Pages, Pages SSG, and force-static App Routes
        // (skipped if memory caching is disabled via cacheMaxMemorySize: 0 or
        // custom cacheHandler/cacheHandlers are configured).
        if (
          config.cacheMaxMemorySize !== 0 &&
          !config.cacheHandler &&
          (!config.cacheHandlers ||
            !Object.values(config.cacheHandlers).some(Boolean))
        ) {
          const indexedStaticRoutes = buildProductionStaticRouteIndex({
            serverDir: serverDirPath,
            prerenderRoutes: prerenderedRoutes,
            generateEtags: config.generateEtags !== false,
            poweredByHeader: config.poweredByHeader !== false,
            interceptionRoutePatterns,
          })
          if (indexedStaticRoutes.size > 0) {
            fastStaticRoutes = indexedStaticRoutes
            const invalidator: StaticRouteInvalidator = {
              onSet(p: string) {
                if (!fastStaticRoutes || fastStaticRoutes.size === 0) return
                const normalized = p.startsWith('/') ? p : `/${p}`
                fastStaticRoutes.delete(normalized)
                if (normalized === '/index') {
                  fastStaticRoutes.delete('/')
                }
                // Also handle /route-cache/.../$<pathname> keys
                const dollarIdx = normalized.indexOf('/$/')
                if (dollarIdx !== -1) {
                  const tail = normalized.slice(dollarIdx + 2)
                  fastStaticRoutes.delete(tail)
                  if (tail === '/index') fastStaticRoutes.delete('/')
                }
              },
              onRevalidateTag(tags: string | string[]) {
                if (!fastStaticRoutes || fastStaticRoutes.size === 0) return
                const tagList = Array.isArray(tags) ? tags : [tags]
                for (const [key, entry] of fastStaticRoutes) {
                  if (!entry.cacheTags) {
                    fastStaticRoutes.delete(key)
                    continue
                  }
                  for (let i = 0; i < tagList.length; i++) {
                    if (entry.cacheTags.has(tagList[i])) {
                      fastStaticRoutes.delete(key)
                      break
                    }
                  }
                }
              },
            }
            // Register on globalThis via Symbol.for() because compiled route
            // modules bundle their own copy of IncrementalCache and do not
            // share module-level state with router-server. Chain onto any
            // existing invalidator so multiple router-server instances in the
            // same process all evict stale entries.
            const g = globalThis as Record<
              symbol,
              StaticRouteInvalidator | undefined
            >
            const prev = g[STATIC_ROUTE_INVALIDATOR_SYMBOL]
            g[STATIC_ROUTE_INVALIDATOR_SYMBOL] = prev
              ? {
                  onSet(p) {
                    prev.onSet(p)
                    invalidator.onSet(p)
                  },
                  onRevalidateTag(t) {
                    prev.onRevalidateTag(t)
                    invalidator.onRevalidateTag(t)
                  },
                }
              : invalidator
          }
        }

        type FastStaticEntry = {
          filePath: string
          mod: any
        }
        type FastDynamicEntry = {
          filePath: string | undefined
          mod: any
          regex: RegExp
          paramNames: Array<[groupKey: string, paramName: string]>
        }

        const exactAppRoutes = new Map<string, FastStaticEntry>()
        const dynamicRouteFiles = new Map<string, string>()

        for (const [pageKey, relFile] of Object.entries(appPathsManifest)) {
          if (!pageKey.endsWith('/route') || !relFile.endsWith('.js')) continue
          const pathname = appRoutesManifest[pageKey]
          if (!pathname) continue
          // Exclude Edge-runtime App Routes so they dispatch through runEdgeFunction.
          if (edgeFunctions.has(pageKey) || edgeFunctions.has(pathname)) {
            continue
          }
          const filePath = path.join(serverDirPath, relFile)
          if (pathname.includes('[')) {
            if (!prerenderedDynamic[pathname]) {
              dynamicRouteFiles.set(pathname, filePath)
            }
          } else if (
            !prerenderedRoutes[pathname] &&
            !fsChecker.publicFolderItems.has(pathname) &&
            !fsChecker.staticMetadataFiles.has(pathname)
          ) {
            exactAppRoutes.set(pathname, { filePath, mod: undefined })
          }
        }

        const dynamicByTwoSeg = new Map<string, FastDynamicEntry[]>()
        const dynamicByOneSeg = new Map<string, FastDynamicEntry[]>()
        const dynamicWildcard: FastDynamicEntry[] = []

        const isStaticSeg = (seg: string | undefined): seg is string =>
          Boolean(
            seg &&
            !seg.includes('[') &&
            !seg.includes('(') &&
            !seg.includes('*')
          )

        // Include ALL dynamic routes from routes-manifest in exact priority
        // order (non-App-Route entries carry filePath: undefined and cause
        // an immediate fallback so routing precedence is 100% preserved).
        for (const dyn of routesManifest.dynamicRoutes || []) {
          const filePath = dynamicRouteFiles.get(dyn.page)
          const paramNames: Array<[string, string]> = []
          if (filePath && dyn.routeKeys && !dyn.page.includes('[...')) {
            for (const [groupKey, rawName] of Object.entries(dyn.routeKeys)) {
              const name = rawName.startsWith('nxtP')
                ? rawName.slice(4)
                : rawName
              paramNames.push([groupKey, name])
            }
          }
          const entry: FastDynamicEntry = {
            filePath,
            mod: undefined,
            regex: new RegExp(dyn.namedRegex || dyn.regex),
            paramNames,
          }
          const s2 = dyn.page.indexOf('/', 1)
          const seg1 = s2 === -1 ? dyn.page.slice(1) : dyn.page.slice(1, s2)
          if (isStaticSeg(seg1)) {
            const s3 = s2 === -1 ? -1 : dyn.page.indexOf('/', s2 + 1)
            const seg2 =
              s2 === -1
                ? undefined
                : s3 === -1
                  ? dyn.page.slice(s2 + 1)
                  : dyn.page.slice(s2 + 1, s3)
            if (isStaticSeg(seg2)) {
              const k = `${seg1}/${seg2}`
              let b = dynamicByTwoSeg.get(k)
              if (!b) {
                b = []
                dynamicByTwoSeg.set(k, b)
              }
              b.push(entry)
            } else {
              let b = dynamicByOneSeg.get(seg1)
              if (!b) {
                b = []
                dynamicByOneSeg.set(seg1, b)
              }
              b.push(entry)
            }
          } else {
            dynamicWildcard.push(entry)
          }
        }

        if (
          exactAppRoutes.size > 0 ||
          dynamicRouteFiles.size > 0 ||
          (staticAssetIndex !== undefined && staticAssetIndex.size > 0) ||
          (fastStaticRoutes !== undefined && fastStaticRoutes.size > 0)
        ) {
          const defaultHost =
            handlers.server.hostname || opts.hostname || 'localhost'
          const formattedHost = formatHostname(opts.hostname || 'localhost')
          const serverPort = opts.port
          const serverPortStr = serverPort ? String(serverPort) : undefined
          const httpOriginPrefix = serverPort
            ? `http://${formattedHost}:${serverPort}`
            : undefined
          const httpsOriginPrefix = serverPort
            ? `https://${formattedHost}:${serverPort}`
            : undefined
          const trustHostHeader = Boolean(config.experimental.trustHostHeader)
          const allowTestHeaders = Boolean(
            process.env.NEXT_PRIVATE_TEST_HEADERS
          )
          const hasPublicOrMeta =
            fsChecker.publicFolderItems.size > 0 ||
            fsChecker.staticMetadataFiles.size > 0
          const noop = () => {}
          const getFastWaitUntil = (): WaitUntil | undefined => {
            const builtinRequestContext = getBuiltinRequestContext()
            if (builtinRequestContext) {
              return builtinRequestContext.waitUntil
            }
            if (!fastAwaiter) {
              fastAwaiter = new AwaiterOnce({ onError: console.error })
            }
            return fastAwaiter.waitUntil
          }

          const matchDynList = (
            list: FastDynamicEntry[] | undefined,
            pathname: string
          ):
            | {
                entry: FastDynamicEntry
                params: Record<string, string> | undefined
              }
            | undefined => {
            if (!list) return undefined
            for (let i = 0; i < list.length; i++) {
              const entry = list[i]
              const m = entry.regex.exec(pathname)
              if (!m) continue
              if (!entry.filePath) {
                return { entry, params: undefined }
              }
              let params: Record<string, string> | undefined
              const groups = m.groups
              if (groups && entry.paramNames.length > 0) {
                let allSimple = true
                const extracted: Record<string, string> = {}
                for (let j = 0; j < entry.paramNames.length; j++) {
                  const [groupKey, paramName] = entry.paramNames[j]
                  const val = groups[groupKey]
                  if (
                    val === undefined ||
                    val.includes('%') ||
                    val.includes('/') ||
                    val.includes('[')
                  ) {
                    allSimple = false
                    break
                  }
                  extracted[paramName] = val
                }
                if (allSimple) {
                  params = extracted
                }
              }
              return { entry, params }
            }
            return undefined
          }

          const RESOLVED_VOID = Promise.resolve()

          fastAppRouteHandler = (req, res) => {
            const rawUrl = req.url
            if (
              !rawUrl ||
              rawUrl.charCodeAt(0) !== 47 /* '/' */ ||
              rawUrl.includes('..') ||
              rawUrl.includes('/.') ||
              rawUrl.includes('\\') ||
              rawUrl.includes('#') ||
              rawUrl.includes('\0')
            ) {
              return false
            }

            const qIdx = rawUrl.indexOf('?')
            const pathname = qIdx === -1 ? rawUrl : rawUrl.slice(0, qIdx)
            if (
              pathname === '/index' ||
              pathname.includes('//') ||
              (pathname.length > 1 &&
                pathname.charCodeAt(pathname.length - 1) === 47) /* '/' */ ||
              (hasLegacyStaticDir && pathname.startsWith('/static/'))
            ) {
              return false
            }

            // Nitro-style static asset fast path (`/_next/static/*` and `public/*`).
            // Precedence matches filesystem.ts: static assets come before App/Pages routes.
            if (staticAssetIndex !== undefined && staticAssetIndex.size > 0) {
              const staticAsset = staticAssetIndex.get(pathname)
              if (staticAsset !== undefined) {
                if (canServeStaticAssetFast(req, staticAsset)) {
                  const served = serveStaticAssetFast(req, res, staticAsset, {
                    hasCompression: Boolean(compress),
                    beforeDeliver: compress
                      ? () => {
                          // @ts-expect-error not express req/res
                          compress(req, res, noop)
                          res.once('close', () => {
                            if (res.writableFinished) return
                            releaseCompressionStream(res)
                          })
                        }
                      : undefined,
                    onErrorFallback: () => {
                      staticAssetIndex?.delete(pathname)
                      return requestHandlerInner(req, res)
                    },
                  })
                  if (served !== false) {
                    return served
                  }
                }
                return false
              }
            }

            if (
              rawUrl.charCodeAt(1) === 95 /* '_' -> /_next */ ||
              pathname.includes('%')
            ) {
              return false
            }
            if (
              Boolean(process.env.NEXT_OTEL_PERFORMANCE_PREFIX) ||
              getTracer().isOpenTelemetryEnabled()
            ) {
              return false
            }

            // Nitro-style fast path for immutable build-time prerendered routes
            // (App Router static pages, Pages Router SSG, force-static App Routes).
            if (
              fastStaticRoutes !== undefined &&
              fastStaticRoutes.size > 0 &&
              qIdx === -1
            ) {
              const staticRoute = fastStaticRoutes.get(pathname)
              if (staticRoute !== undefined) {
                if (canServeStaticRouteFast(req)) {
                  if (compress) {
                    // @ts-expect-error not express req/res
                    compress(req, res, noop)
                    res.once('close', () => {
                      if (res.writableFinished) return
                      releaseCompressionStream(res)
                    })
                  }
                  return serveStaticRouteFast(req, res, staticRoute, {
                    hasCompression: Boolean(compress),
                    onErrorFallback: () => {
                      fastStaticRoutes?.delete(pathname)
                      return requestHandlerInner(req, res)
                    },
                  })
                }
                return false
              }
            }

            const headers = req.headers
            if (
              headers['x-nextjs-data'] !== undefined ||
              headers['rsc'] !== undefined ||
              headers['next-action'] !== undefined ||
              headers['x-middleware-subrequest'] !== undefined
            ) {
              return false
            }

            let matchedEntry: FastStaticEntry | FastDynamicEntry | undefined =
              exactAppRoutes.get(pathname)
            let matchedParams: Record<string, string> | undefined

            if (matchedEntry === undefined) {
              if (
                fsChecker.appFiles.has(pathname) ||
                fsChecker.pageFiles.has(pathname) ||
                (hasPublicOrMeta &&
                  (fsChecker.publicFolderItems.has(pathname) ||
                    fsChecker.staticMetadataFiles.has(pathname)))
              ) {
                return false
              }
              const s2 = pathname.indexOf('/', 1)
              const seg1 = s2 === -1 ? pathname.slice(1) : pathname.slice(1, s2)
              const s3 = s2 === -1 ? -1 : pathname.indexOf('/', s2 + 1)
              const twoSegList =
                s2 === -1
                  ? undefined
                  : dynamicByTwoSeg.get(
                      s3 === -1 ? pathname.slice(1) : pathname.slice(1, s3)
                    )
              const dynMatch =
                matchDynList(twoSegList, pathname) ??
                matchDynList(dynamicByOneSeg.get(seg1), pathname) ??
                matchDynList(dynamicWildcard, pathname)
              if (!dynMatch || !dynMatch.entry.filePath) return false
              matchedEntry = dynMatch.entry
              matchedParams = dynMatch.params
            }

            if (!allowTestHeaders) {
              filterInternalHeaders(headers)
            }

            if (compress) {
              // @ts-expect-error not express req/res
              compress(req, res, noop)
              res.once('close', () => {
                if (res.writableFinished) return
                releaseCompressionStream(res)
              })
            }

            const isSocketEncrypted = Boolean(
              (req.socket as TLSSocket)?.encrypted
            )
            const xForwardedProto = headers['x-forwarded-proto']
            const isHttps = xForwardedProto
              ? xForwardedProto === 'https'
              : isSocketEncrypted
            headers['x-forwarded-host'] ??= headers.host ?? defaultHost
            headers['x-forwarded-port'] ??=
              serverPortStr ?? (isHttps ? '443' : '80')
            headers['x-forwarded-proto'] ??= isHttps ? 'https' : 'http'
            headers['x-forwarded-for'] ??= req.socket?.remoteAddress

            const proto =
              isSocketEncrypted ||
              headers['x-forwarded-proto']?.includes('https')
                ? 'https'
                : 'http'
            const initURL = trustHostHeader
              ? `https://${headers.host || 'localhost'}${rawUrl}`
              : serverPort
                ? `${proto === 'https' ? httpsOriginPrefix : httpOriginPrefix}${rawUrl}`
                : rawUrl
            // Pass the absolute distDir like NextNodeServer does. Without it the
            // route module falls back to its build-time relative distDir, which
            // resolves to the wrong place when distDir is outside the project
            // (for example Nx's `../../dist/apps/<app>/.next`).
            const requestMeta: RequestMeta = matchedParams
              ? {
                  relativeProjectDir,
                  distDir: distDirPath,
                  initURL,
                  initProtocol: proto,
                  params: matchedParams,
                }
              : {
                  relativeProjectDir,
                  distDir: distDirPath,
                  initURL,
                  initProtocol: proto,
                }

            const waitUntil = getFastWaitUntil()
            let mod = matchedEntry.mod
            if (mod === undefined) {
              mod = require(matchedEntry.filePath!)
              if (mod && typeof mod.then === 'function') {
                return mod.then((resolved: any) => {
                  matchedEntry!.mod = resolved
                  return resolved.handler(req, res, { requestMeta, waitUntil })
                })
              }
              matchedEntry.mod = mod
            }

            const result = mod.handler(req, res, { requestMeta, waitUntil })
            return result === undefined ? RESOLVED_VOID : result
          }
        }
      }
    } catch {
      // Fall back to standard router-server pipeline if manifest lookup fails.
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

        const isHMRRequest = req.url.startsWith(
          ensureLeadingSlash(`${hmrPrefix}/_next/hmr`)
        )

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
            }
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
    agentFeedback: config.experimental.agentFeedback,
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
