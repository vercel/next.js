import { getRouteCacheKey } from '../server/lib/route-cache-key'
import type { RouteCacheMetadata } from './routes/types'
import type {
  ExportPagesInput,
  ExportPageInput,
  ExportPageTrace,
  ExportPageResult,
  ExportRouteResult,
  WorkerRenderOpts,
  ExportPagesResult,
  ExportPathEntry,
} from './types'
import type {
  AppPageModule,
  RouteMatch,
} from '../server/route-modules/app-page/module'
import type { PagesModule } from '../server/route-modules/pages/module.compiled'

import '../server/node-environment'
import { installBindings } from '../build/swc/install-bindings'
import { installCodeFrameSupport } from '../server/lib/install-code-frame'

process.env.NEXT_IS_EXPORT_WORKER = 'true'

import { extname, join, dirname, sep } from 'path'
import fs from 'fs/promises'
import v8 from 'v8'
import { isMainThread } from 'worker_threads'
import { loadComponents } from '../server/load-components'
import { isDynamicRoute } from '../shared/lib/router/utils/is-dynamic'
import { normalizePagePath } from '../shared/lib/page-path/normalize-page-path'
import { normalizeLocalePath } from '../shared/lib/i18n/normalize-locale-path'
import { setHttpClientAndAgentOptions } from '../server/setup-http-agent-env'
import { addRequestMeta } from '../server/request-meta'
import { normalizeAppPath } from '../shared/lib/router/utils/app-paths'
import { removeTrailingSlash } from '../shared/lib/router/utils/remove-trailing-slash'

import { createRequestResponseMocks } from '../server/lib/mock-request'
import { isAppRouteRoute } from '../lib/is-app-route-route'
import { hasNextSupport } from '../server/ci-info'
import { exportAppRoute } from './routes/app-route'
import { exportAppPage } from './routes/app-page'
import { exportPagesPage } from './routes/pages'
import { getParams } from './helpers/get-params'
import { createIncrementalCache } from './helpers/create-incremental-cache'
import { isDynamicUsageError } from './helpers/is-dynamic-usage-error'
import { isBailoutToCSRError } from '../shared/lib/lazy-dynamic/bailout-to-csr'
import {
  getGc,
  isMemoryPressureNotification,
  type MemoryPressureLevel,
  unavailableGc,
} from '../lib/memory/pressure'
import {
  turborepoTraceAccess,
  TurborepoAccessTraceResult,
} from '../build/turborepo-access-trace'
import type { Params } from '../server/request/params'
import {
  createOpaqueFallbackRouteParams,
  type OpaqueFallbackRouteParams,
} from '../server/request/fallback-params'
import { needsExperimentalReact } from '../lib/needs-experimental-react'
import type { AppRouteRouteModule } from '../server/route-modules/app-route/module.compiled'
import { isStaticGenBailoutError } from '../client/components/static-generation-bailout'
import type { PagesRenderContext, PagesSharedContext } from '../server/render'
import type { AppSharedContext } from '../server/app-render/app-render'
import { MultiFileWriter } from '../lib/multi-file-writer'
import { createRenderResumeDataCache } from '../server/resume-data-cache/resume-data-cache'
import { formatLoggedExportPath, getExportPathPageKey } from './utils'
import { installGlobalBehaviors } from '../server/node-environment-extensions/global-behaviors'
import {
  getStaticGenerationProfiler,
  getStaticWorkerId,
} from './static-generation-profile'
import type { StaticGenerationPhase } from './static-generation-profile'
import type { WorkerRenderOptsPartial } from './types'
import { AdaptiveWorkerSession } from './adaptive/worker-session'
import { createAdmissionConfig } from './adaptive/admission-controller'
import { MemoryMonitor } from './adaptive/memory-monitor'
import type {
  AdaptiveSessionInput,
  AdaptiveStepInput,
  AdaptiveStepResult,
  AdaptiveWorkerMemory,
} from './adaptive/types'
// TODO(as-any): pre-existing cast, not yet reviewed
// eslint-disable-next-line @next/internal/no-as-any
;(globalThis as any).__NEXT_DATA__ = {
  nextExport: true,
}

type IncrementalCacheOptions = Parameters<typeof createIncrementalCache>[0]

/**
 * With `staticGenerationAdaptive`, pages arrive in many small steps. Keep one
 * incremental cache per worker for the whole session and phase, so the
 * in-memory fetch cache is shared by every page this worker renders in that
 * phase, as it was when each worker got one big batch.
 *
 * The cache is rebuilt when the session, the phase, or any cache option
 * changes, so nothing leaks between `exportApp` runs or between the initial
 * and final (fallback shell) phases.
 */
let sharedIncrementalCache:
  | {
      key: string
      cache: ReturnType<typeof createIncrementalCache>
    }
  | undefined

function getSharedIncrementalCache(
  scope: { sessionId: string | undefined; phase: string },
  options: IncrementalCacheOptions
): ReturnType<typeof createIncrementalCache> {
  const key = JSON.stringify([
    scope.sessionId,
    scope.phase,
    options.cacheHandler,
    options.cacheMaxMemorySize,
    options.fetchCacheKeyPrefix,
    options.distDir,
    options.dir,
    options.flushToDisk,
    options.cacheHandlers,
  ])
  if (sharedIncrementalCache?.key !== key) {
    const cache = createIncrementalCache(options)
    sharedIncrementalCache = { key, cache }
    // Don't keep a failed creation around; the next call retries.
    cache.catch(() => {
      if (sharedIncrementalCache?.cache === cache) {
        sharedIncrementalCache = undefined
      }
    })
  }
  return sharedIncrementalCache.cache
}

class TimeoutError extends Error {
  code = 'NEXT_EXPORT_TIMEOUT_ERROR'
}

class ExportPageError extends Error {
  code = 'NEXT_EXPORT_PAGE_ERROR'
}

/**
 * Set to true when prerenderEarlyExit fires. Suppresses logging from other
 * pages that are concurrently in-flight so the user only sees the first error.
 */
let isEarlyExiting = false

/**
 * Saved reference to the real console.error. When isEarlyExiting is set we
 * replace console.error with a no-op so that render-time logging from
 * concurrent pages (e.g. logDisallowedDynamicError) is silenced.
 */
let realConsoleError: typeof console.error = console.error

function setEarlyExiting(): void {
  isEarlyExiting = true
  // Silence all further console.error output so concurrent pages don't
  // produce noise after the first failure has been reported.
  console.error = () => {}
}

async function exportPageImpl(
  input: ExportPageInput,
  fileWriter: MultiFileWriter
): Promise<ExportRouteResult | undefined> {
  const {
    exportPath,
    distDir,
    pagesDataDir,
    buildExport = false,
    subFolders = false,
    optimizeCss,
    disableOptimizedLoading,
    debugOutput = false,
    enableExperimentalReact,
    trailingSlash,
    sriEnabled,
    renderOpts: commonRenderOpts,
    outDir: commonOutDir,
    buildId,
    deploymentId,
    clientAssetToken,
    renderResumeDataCache,
    useScopedBuildArtifacts,
  } = input

  if (enableExperimentalReact) {
    process.env.__NEXT_EXPERIMENTAL_REACT = 'true'
  }

  const {
    path,
    page,

    // The parameters that are currently unknown.
    _fallbackRouteParams = [],

    _notFoundParams: notFoundParams,

    // Check if this is an `app/` page.
    _isAppDir: isAppDir = false,

    // Check if this should error when dynamic usage is detected.
    _isDynamicError: isDynamicError = false,

    // If this page supports partial prerendering, then we need to pass that to
    // the renderOpts.
    _isRoutePPREnabled: isRoutePPREnabled,

    // Configure the rendering of the page to allow that an empty static shell
    // is generated while rendering using PPR and Cache Components.
    _allowEmptyStaticShell: allowEmptyStaticShell = false,

    // When true, attempt to run build-time instant validation for this export path.
    _runInstantValidation: runInstantValidation = false,

    // When true, a fallback shell for this path could later be upgraded to a
    // concrete version (it has a `generateStaticParams` candidate param).
    _isFallbackUpgradeable: isFallbackUpgradeable = false,

    // Pull the original query out.
    query: originalQuery = {},
  } = exportPath

  const fallbackRouteParams: OpaqueFallbackRouteParams | null =
    createOpaqueFallbackRouteParams(_fallbackRouteParams)

  let query = { ...originalQuery }
  const pathname = normalizeAppPath(page)
  const isDynamic = isDynamicRoute(page)
  const outDir = isAppDir ? join(distDir, 'server/app') : commonOutDir

  const filePath = normalizePagePath(path)

  let updatedPath = exportPath._ssgPath || path
  let locale = exportPath._locale || commonRenderOpts.locale

  if (commonRenderOpts.locale && !isAppDir) {
    const localePathResult = normalizeLocalePath(path, commonRenderOpts.locales)

    if (localePathResult.detectedLocale) {
      updatedPath = localePathResult.pathname
      locale = localePathResult.detectedLocale
    }
  }

  // We need to show a warning if they try to provide query values
  // for an auto-exported page since they won't be available
  const hasOrigQueryValues = Object.keys(originalQuery).length > 0

  // Check if the page is a specified dynamic route
  const { pathname: nonLocalizedPath } = normalizeLocalePath(
    path,
    commonRenderOpts.locales
  )

  let params: Params | undefined

  if (isDynamic && page !== nonLocalizedPath) {
    const normalizedPage = isAppDir ? normalizeAppPath(page) : page

    params = getParams(normalizedPage, updatedPath)
  }

  let initialStatusCode = 200

  // If this is a status code page, then set the response code.
  for (const statusCode of [404, 500]) {
    if (
      [
        `/${statusCode}`,
        `/${statusCode}.html`,
        `/${statusCode}/index.html`,
      ].some((p) => p === updatedPath || `/${locale}${p}` === updatedPath)
    ) {
      initialStatusCode = statusCode
    }
  }

  // Ensure that the URL has a trailing slash if it's configured.
  const requestUrl =
    trailingSlash && !updatedPath.endsWith('/')
      ? updatedPath + '/'
      : updatedPath

  // Resolve the pathname without a trailing slash for app page rendering.
  const resolvedPathname = removeTrailingSlash(updatedPath)

  // Pages and Route Handlers retain their HTTP adapters. App Page prerenders
  // consume parsed inputs and output metadata without constructing transport.
  const createTransportMocks = () => {
    const { req, res } = createRequestResponseMocks({ url: requestUrl })
    res.statusCode = initialStatusCode
    if (
      locale &&
      buildExport &&
      commonRenderOpts.domainLocales &&
      commonRenderOpts.domainLocales.some(
        (dl) =>
          dl.defaultLocale === locale || dl.locales?.includes(locale || '')
      )
    ) {
      addRequestMeta(req, 'isLocaleDomain', true)
    }
    return { req, res }
  }

  const getHtmlFilename = (p: string) =>
    subFolders ? `${p}${sep}index.html` : `${p}.html`

  let htmlFilename = getHtmlFilename(filePath)

  // dynamic routes can provide invalid extensions e.g. /blog/[...slug] returns an
  // extension of `.slug]`
  const pageExt = isDynamic || isAppDir ? '' : extname(page)
  const pathExt = isDynamic || isAppDir ? '' : extname(path)

  // force output 404.html for backwards compat
  if (path === '/404.html') {
    htmlFilename = path
  }
  // Make sure page isn't a folder with a dot in the name e.g. `v1.2`
  else if (pageExt !== pathExt && pathExt !== '') {
    const isBuiltinPaths = ['/500', '/404'].some(
      (p) => p === path || p === path + '.html'
    )
    // If the ssg path has .html extension, and it's not builtin paths, use it directly
    // Otherwise, use that as the filename instead
    const isHtmlExtPath = !isBuiltinPaths && path.endsWith('.html')
    htmlFilename = isHtmlExtPath ? getHtmlFilename(path) : path
  } else if (path === '/') {
    // If the path is the root, just use index.html
    htmlFilename = 'index.html'
  }

  const components = await loadComponents({
    distDir,
    page,
    isAppPath: isAppDir,
    isDev: false,
    sriEnabled,
    needsManifestsForLegacyReasons: true,
  })

  const routeCache: RouteCacheMetadata | undefined =
    buildExport &&
    commonRenderOpts.nextConfigOutput !== 'export' &&
    (isAppDir || components.getStaticProps)
      ? {
          key: getRouteCacheKey(path, components.routeModule.cacheOwner),
          owner: components.routeModule.cacheOwner,
          isFallback: isAppDir
            ? fallbackRouteParams != null && fallbackRouteParams.size > 0
            : (exportPath._pagesFallback ?? false),
        }
      : undefined
  const htmlFilepath =
    useScopedBuildArtifacts && routeCache
      ? join(distDir, 'server', `${routeCache.key}.html`)
      : join(outDir, htmlFilename)
  const routePagesDataDir =
    useScopedBuildArtifacts && routeCache
      ? join(distDir, 'server')
      : pagesDataDir
  if (useScopedBuildArtifacts && routeCache) {
    htmlFilename = `${routeCache.key}.html`
  }
  await fs.mkdir(dirname(htmlFilepath), { recursive: true })

  // Handle App Routes.
  if (isAppDir && isAppRouteRoute(page)) {
    const { req, res } = createTransportMocks()
    return exportAppRoute(
      req,
      res,
      params,
      page,
      components.routeModule as AppRouteRouteModule,
      commonRenderOpts.incrementalCache,
      commonRenderOpts.cacheLifeProfiles,
      htmlFilepath,
      fileWriter,
      commonRenderOpts.cacheComponents,
      commonRenderOpts.staticPageGenerationTimeout,
      commonRenderOpts.experimental,
      buildId,
      deploymentId,
      routeCache
    )
  }

  const renderOpts: WorkerRenderOpts = {
    ...components,
    ...commonRenderOpts,
    params,
    optimizeCss,
    disableOptimizedLoading,
    locale,
    supportsDynamicResponse: false,
    // During the export phase in next build, we always enable the streaming metadata since if there's
    // any dynamic access in metadata we can determine it in the build phase.
    // If it's static, then it won't affect anything.
    // If it's dynamic, then it can be handled when request hits the route.
    serveStreamingMetadata: true,
    allowEmptyStaticShell,
    runInstantValidation,
    isFallbackUpgradeable,
    notFoundParams,
    experimental: {
      ...commonRenderOpts.experimental,
      isRoutePPREnabled,
    },
    renderResumeDataCache,
  }

  // Handle App Pages
  if (isAppDir) {
    const routeMatch: RouteMatch = {
      resolvedPathname,
      // Build prerenders currently have no Vary header to mark interception.
      couldBeIntercepted: false,
    }
    const sharedContext: AppSharedContext = {
      buildId,
      deploymentId,
      clientAssetToken,
    }

    return exportAppPage(
      initialStatusCode,
      requestUrl,
      page,
      path,
      pathname,
      query,
      fallbackRouteParams,
      renderOpts as WorkerRenderOpts<AppPageModule>,
      htmlFilepath,
      debugOutput,
      isDynamicError,
      fileWriter,
      sharedContext,
      routeMatch,
      routeCache
    )
  } else {
    const sharedContext: PagesSharedContext = {
      buildId,
      deploymentId,
      clientAssetToken,
      customServer: undefined,
    }

    const renderContext: PagesRenderContext = {
      isFallback: exportPath._pagesFallback ?? false,
      isDraftMode: false,
      developmentNotFoundSourcePage: undefined,
    }

    const { req, res } = createTransportMocks()
    return exportPagesPage(
      req,
      res,
      path,
      page,
      query,
      params,
      htmlFilepath,
      htmlFilename,
      routePagesDataDir,
      buildExport,
      isDynamic,
      sharedContext,
      renderContext,
      hasOrigQueryValues,
      renderOpts as WorkerRenderOpts<PagesModule>,
      components,
      fileWriter,
      routeCache
    )
  }
}

type ExportPageContext = {
  input: Pick<
    ExportPagesInput,
    | 'buildId'
    | 'deploymentId'
    | 'clientAssetToken'
    | 'distDir'
    | 'outDir'
    | 'pagesDataDir'
    | 'nextConfig'
    | 'options'
  >
  renderOpts: WorkerRenderOptsPartial
  phase: StaticGenerationPhase
  profiler: ReturnType<typeof getStaticGenerationProfiler>
}

/**
 * Per-process setup shared by `exportPages` and `exportPagesAdaptive`.
 */
async function prepareExportWorker(
  nextConfig: ExportPagesInput['nextConfig']
): Promise<void> {
  // Load native bindings in the worker process so that code frame rendering
  // (which uses the native codeFrameColumns function) works during prerendering.
  await installBindings()
  installCodeFrameSupport()

  // Reset per-call so the flag doesn't leak across sequential batches.
  // Restore console.error first (realConsoleError is still the original captured
  // at module load; reassigning it here would overwrite it with the no-op set by
  // setEarlyExiting() if a previous batch triggered an early exit).
  console.error = realConsoleError
  isEarlyExiting = false

  installGlobalBehaviors(nextConfig)

  if (nextConfig.enablePrerenderSourceMaps) {
    try {
      // Same as `next dev`
      // Limiting the stack trace to a useful amount of frames is handled by ignore-listing.
      // TODO: How high can we go without severely impacting CPU/memory?
      Error.stackTraceLimit = 50
    } catch {}
  }
}

function getIncrementalCacheOptions(
  input: Pick<
    ExportPagesInput,
    | 'cacheHandler'
    | 'cacheMaxMemorySize'
    | 'fetchCacheKeyPrefix'
    | 'distDir'
    | 'dir'
    | 'nextConfig'
  >
): IncrementalCacheOptions {
  return {
    cacheHandler: input.cacheHandler,
    cacheMaxMemorySize: input.cacheMaxMemorySize,
    fetchCacheKeyPrefix: input.fetchCacheKeyPrefix,
    distDir: input.distDir,
    dir: input.dir,
    // skip writing to disk in minimal mode for now, pending some
    // changes to better support it
    flushToDisk: !hasNextSupport,
    cacheHandlers: input.nextConfig.cacheHandlers,
  }
}

async function exportPageWithRetry(
  context: ExportPageContext,
  exportPath: ExportPathEntry,
  maxAttempts: number,
  serializedRenderResumeDataCache: string | undefined,
  placement?: string
): Promise<ExportPagesResult[number]> {
  const { input, renderOpts, phase, profiler } = context
  const { distDir, outDir, pagesDataDir, nextConfig, options } = input
  const { page, path } = exportPath
  const pageKey = getExportPathPageKey(exportPath)
  const loggedPageKey = formatLoggedExportPath(pageKey)
  let attempt = 0
  let result
  const pageTraces: ExportPageTrace[] = []

  const hasDebuggerAttached =
    // Also tests for `inspect-brk`
    process.env.NODE_OPTIONS?.includes('--inspect')

  const profiledPage = profiler?.beginPage()

  try {
    const renderResumeDataCache = serializedRenderResumeDataCache
      ? createRenderResumeDataCache(
          serializedRenderResumeDataCache,
          renderOpts.experimental.maxPostponedStateSizeBytes,
          renderOpts.experimental.disableResumeDataCacheCompression
        )
      : undefined

    while (attempt < maxAttempts) {
      // Cleared once the race settles (resolved or rejected), so a finished
      // export doesn't leave a ref'd timer behind that keeps the worker alive.
      let timeoutTimer: ReturnType<typeof setTimeout> | undefined
      try {
        result = await Promise.race<ExportPageResult | undefined>([
          exportPage(
            {
              exportPath,
              distDir,
              outDir,
              pagesDataDir,
              renderOpts,
              trailingSlash: nextConfig.trailingSlash,
              subFolders: nextConfig.trailingSlash && !options.buildExport,
              buildExport: options.buildExport,
              optimizeCss: nextConfig.experimental.optimizeCss,
              disableOptimizedLoading:
                nextConfig.experimental.disableOptimizedLoading,
              httpAgentOptions: nextConfig.httpAgentOptions,
              debugOutput: options.debugOutput,
              enableExperimentalReact: needsExperimentalReact(nextConfig),
              sriEnabled: Boolean(nextConfig.experimental.sri?.algorithm),
              buildId: input.buildId,
              deploymentId: input.deploymentId,
              clientAssetToken: input.clientAssetToken,
              renderResumeDataCache,
              useScopedBuildArtifacts:
                Boolean(nextConfig.adapterPath) &&
                nextConfig.output !== 'export' &&
                options.buildExport,
            },
            pageTraces
          ),
          hasDebuggerAttached
            ? // With a debugger attached, exporting can take infinitely if we paused script execution.
              new Promise(() => {})
            : // If exporting the page takes longer than the timeout, reject the promise.
              new Promise((_, reject) => {
                timeoutTimer = setTimeout(() => {
                  reject(new TimeoutError())
                }, nextConfig.staticPageGenerationTimeout * 1000)
              }),
        ]).finally(() => clearTimeout(timeoutTimer))

        // If there was an error in the export, throw it immediately. In the catch block, we might retry the export,
        // or immediately fail the build, depending on user configuration. We might also continue on and attempt other pages.
        if (result && 'error' in result) {
          throw new ExportPageError()
        }

        // If the export succeeds, break out of the retry loop
        break
      } catch (err) {
        // The only error that should be caught here is an ExportError, as `exportPage` doesn't throw and instead returns an object with an `error` property.
        // This is an overly cautious check to ensure that we don't accidentally catch an unexpected error.
        if (!(err instanceof ExportPageError || err instanceof TimeoutError)) {
          throw err
        }

        if (err instanceof TimeoutError) {
          // If the export times out, we will restart the worker up to 3 times.
          maxAttempts = 3
        }

        // We've reached the maximum number of attempts
        if (attempt >= maxAttempts - 1) {
          // Log a message if we've reached the maximum number of attempts.
          // We only care to do this if maxAttempts was configured.
          if (maxAttempts > 1) {
            console.info(
              `Failed to build ${loggedPageKey} after ${maxAttempts} attempts.`
            )
          }
          // If prerenderEarlyExit is enabled, we'll exit the build immediately.
          if (nextConfig.experimental.prerenderEarlyExit) {
            // If another page already triggered an early exit, this page's
            // promise was abandoned by the outer Promise.all. Throwing here
            // would produce an unhandled rejection, so return silently instead.
            if (isEarlyExiting) {
              return { result: undefined, path, page, pageKey }
            }
            // Suppress output from any concurrently-running pages so the user
            // only sees the error from the first failing page.
            setEarlyExiting()
            const exportError: Error & {
              code?: string
              isPrerenderEarlyExit?: boolean
            } = new Error(
              `Export encountered an error on ${loggedPageKey}, exiting the build.`
            )
            exportError.code = 'NEXT_EXPORT_ERROR'
            // Lets the build tell an early exit apart from the end-of-build
            // export failure summary (which uses the same code).
            exportError.isPrerenderEarlyExit = true
            throw exportError
          } else {
            // Otherwise, this is a no-op. The build will continue, and a summary of failed pages will be displayed at the end.
          }
        } else {
          // Otherwise, we have more attempts to make. Wait before retrying
          if (err instanceof TimeoutError) {
            console.info(
              `Failed to build ${loggedPageKey} (attempt ${attempt + 1} of ${maxAttempts}) because it took more than ${nextConfig.staticPageGenerationTimeout} seconds. Retrying again shortly.`
            )
          } else {
            console.info(
              `Failed to build ${loggedPageKey} (attempt ${attempt + 1} of ${maxAttempts}). Retrying again shortly.`
            )
          }

          // Exponential backoff with random jitter to avoid thundering herd on retries
          const baseDelay = 500 // 500ms
          const maxDelay = 2000 // 2 seconds
          const delay = Math.min(baseDelay * Math.pow(2, attempt), maxDelay)
          const jitter = Math.random() * 0.3 * delay // Add up to 30% random jitter
          await new Promise((r) => setTimeout(r, delay + jitter))
        }
      }

      attempt++
    }
  } finally {
    // Also record pages that threw, so the profile's in-flight count stays
    // balanced.
    if (profiler && profiledPage) {
      profiler.endPage(profiledPage, { phase, page, result, placement })
    }
  }

  return { result, path, page, pageKey, pageTraces }
}

export async function exportPages(
  input: ExportPagesInput
): Promise<ExportPagesResult> {
  const {
    exportPaths,
    distDir,
    renderOpts,
    nextConfig,
    renderResumeDataCachesByPage = {},
    phase = 'initial',
    placement,
  } = input

  const profiler = input.profileStaticGeneration
    ? getStaticGenerationProfiler(true)
    : undefined
  const profiledCall = profiler?.beginCall(distDir)
  const results: ExportPagesResult = []

  try {
    await prepareExportWorker(nextConfig)

    // If the fetch cache was enabled, we need to create an incremental
    // cache instance for this page.
    const incrementalCache = await createIncrementalCache(
      getIncrementalCacheOptions(input)
    )

    renderOpts.incrementalCache = incrementalCache
    profiler?.instrumentIncrementalCache(incrementalCache)

    const maxConcurrency =
      nextConfig.experimental.staticGenerationMaxConcurrency ?? 8
    const context: ExportPageContext = { input, renderOpts, phase, profiler }
    const retryCount = nextConfig.experimental.staticGenerationRetryCount ?? 1
    const exportOne = (exportPath: ExportPathEntry) =>
      exportPageWithRetry(
        context,
        exportPath,
        retryCount,
        renderResumeDataCachesByPage[getExportPathPageKey(exportPath)],
        placement
      )

    // With `staticGenerationAdaptive`, pages go through `exportPagesAdaptive`
    // instead, which renders them in a rolling window of adaptive size.
    for (let i = 0; i < exportPaths.length; i += maxConcurrency) {
      const subset = exportPaths.slice(i, i + maxConcurrency)

      const subsetResults = await Promise.all(subset.map(exportOne))

      results.push(...subsetResults)

      // Under memory pressure, collect garbage while nothing is rendering.
      // Skip it after the last batch: the worker is about to report back.
      if (
        memoryPressure !== 'none' &&
        i + maxConcurrency < exportPaths.length
      ) {
        collectGarbage()
      }
    }
  } finally {
    profiledCall?.end(phase, exportPaths.length)
  }

  return results
}

/**
 * The worker's state for one adaptive static generation session (one
 * `exportApp` run). See `export/adaptive/orchestrator.ts` for the parent side.
 */
let adaptiveSession:
  | {
      id: string
      distDir: string
      session: AdaptiveWorkerSession
      monitor: MemoryMonitor
      profiler: ReturnType<typeof getStaticGenerationProfiler>
      timer: NodeJS.Timeout
    }
  | undefined

let memoryPressure: MemoryPressureLevel = 'none'

/**
 * Receives notifications from the parent process (see `Worker.notifyAll`).
 * Under memory pressure the worker collects garbage between batches of pages;
 * when it's critical it also collects right away, between pending tasks.
 *
 * A forced collection costs more than its own pause: it throws away optimized
 * code that depends on objects that were only alive during the last renders,
 * so the next renders run slower until V8 optimizes that code again. That's
 * why this only happens under pressure instead of after every batch.
 */
export function onNotify(payload: unknown): void {
  if (!isMemoryPressureNotification(payload)) return
  memoryPressure = payload.level
  if (memoryPressure === 'critical') {
    setImmediate(collectGarbage)
  }
}

let gcCount = 0
let gcTimeMs = 0

function collectGarbage(): void {
  const gc = getGc()
  // Not available right now (see `getGc`); don't count it as a collection.
  if (gc === unavailableGc) return
  const start = performance.now()
  gc()
  gcTimeMs += performance.now() - start
  if (gcCount++ === 0 && process.env.NEXT_PRIVATE_DEBUG_MEMORY_PRESSURE) {
    process.on('exit', () => {
      console.error(
        `memory pressure: ${gcCount} collections, ${Math.round(gcTimeMs)}ms (pid ${process.pid})`
      )
    })
  }
}

/** Measure an existing pool worker without initializing a render session. */
export function getStaticWorkerMemoryUsage(): AdaptiveWorkerMemory {
  const heap = v8.getHeapStatistics()
  return {
    workerId: getStaticWorkerId(),
    allocated: heap.used_heap_size + (heap.external_memory ?? 0),
    // Worker threads share the parent process's RSS, which is counted there.
    rss: isMainThread ? process.memoryUsage.rss() : 0,
  }
}

function disposeAdaptiveSession() {
  if (!adaptiveSession) return
  clearInterval(adaptiveSession.timer)
  adaptiveSession.monitor.dispose()
  adaptiveSession = undefined
}

async function createAdaptiveSession(
  sessionId: string,
  input: AdaptiveSessionInput,
  maxConcurrency: number | undefined,
  workerId: string
) {
  await prepareExportWorker(input.nextConfig)

  // The parent disables profiling when the profile could not be cleaned up.
  const profiler = input.profileStaticGeneration
    ? getStaticGenerationProfiler(true)
    : undefined
  const incrementalCacheOptions = getIncrementalCacheOptions(input)
  const retryCount =
    input.nextConfig.experimental.staticGenerationRetryCount ?? 1

  // One render options object per phase, each with that phase's cache.
  let current:
    | {
        phase: StaticGenerationPhase
        renderOpts: Promise<WorkerRenderOptsPartial>
      }
    | undefined
  const getRenderOpts = (phase: StaticGenerationPhase) => {
    if (current?.phase !== phase) {
      const entry: NonNullable<typeof current> = {
        phase,
        renderOpts: getSharedIncrementalCache(
          { sessionId, phase },
          incrementalCacheOptions
        ).then((incrementalCache) => {
          profiler?.instrumentIncrementalCache(incrementalCache)
          return { ...input.renderOpts, incrementalCache }
        }),
      }
      current = entry
      // Like `getSharedIncrementalCache`, don't keep a failed creation
      // around, so the next page retries it.
      entry.renderOpts.catch(() => {
        if (current === entry) current = undefined
      })
    }
    return current.renderOpts
  }

  const monitor = new MemoryMonitor()
  const session = new AdaptiveWorkerSession({
    workerId,
    config: createAdmissionConfig({ maxConcurrency }),
    now: () => Date.now(),
    readMemory: () => monitor.read(),
    exportPage: async (task) => {
      const phase = task.phase ?? 'initial'
      const renderOpts = await getRenderOpts(phase)
      return exportPageWithRetry(
        { input, renderOpts, phase, profiler },
        task.exportPath,
        retryCount,
        task.renderResumeDataCache,
        task.placement
      )
    },
  })
  const timer = setInterval(() => session.tick(), 100)
  timer.unref()
  return {
    id: sessionId,
    distDir: input.distDir,
    session,
    monitor,
    profiler,
    timer,
  }
}

/**
 * One scheduling step of adaptive static generation: accept (or refuse) the
 * submitted pages, then resolve once this worker could take more pages or has
 * drained, with the results that finished in the meantime.
 */
export async function exportPagesAdaptive(
  step: AdaptiveStepInput
): Promise<AdaptiveStepResult> {
  const workerId = getStaticWorkerId()

  if (adaptiveSession?.id !== step.sessionId) {
    // A cancelled build has nothing to stop on a worker without the session.
    if (!step.session || step.cancel) {
      return {
        workerId,
        needsSession: true,
        results: [],
        refused: step.submit.map((task) => task.id),
        status: {
          workerId,
          running: 0,
          queued: 0,
          capacity: 0,
          concurrency: 0,
          saturated: false,
          eventLoopUtilization: 0,
          rss: 0,
          rawRss: process.memoryUsage.rss(),
          heapUsed: 0,
          heapLimit: 0,
          memoryUsage: 0,
          memoryPerPage: undefined,
          postGcFloor: undefined,
        },
      }
    }
    disposeAdaptiveSession()
    adaptiveSession = await createAdaptiveSession(
      step.sessionId,
      step.session,
      step.limits.maxConcurrency,
      workerId
    )
  }

  const profiledCall = adaptiveSession.profiler?.beginCall(
    adaptiveSession.distDir
  )
  try {
    return await adaptiveSession.session.step({
      ...step,
      submit: step.submit.map((task) => ({ ...task, phase: step.phase })),
    })
  } finally {
    profiledCall?.end(step.phase, step.submit.length)
  }
}

async function exportPage(
  input: ExportPageInput,
  pageTraces: ExportPageTrace[]
): Promise<ExportPageResult | undefined> {
  // Configure the http agent.
  setHttpClientAndAgentOptions({
    httpAgentOptions: input.httpAgentOptions,
  })

  const fileWriter = new MultiFileWriter({
    writeFile: (filePath, data) => fs.writeFile(filePath, data),
    mkdir: (dir) => fs.mkdir(dir, { recursive: true }),
  })

  const start = Date.now()

  const turborepoAccessTraceResult = new TurborepoAccessTraceResult()

  // Export the page.
  let result: ExportRouteResult | undefined
  try {
    const renderStart = process.hrtime.bigint()
    let failed = true
    try {
      result = await turborepoTraceAccess(
        () => exportPageImpl(input, fileWriter),
        turborepoAccessTraceResult
      )
      failed = Boolean(result && 'error' in result)
    } finally {
      pageTraces.push({
        startTime: start,
        duration: Number(process.hrtime.bigint() - renderStart),
        workerId: getStaticWorkerId(),
        failed,
      })
    }

    // Wait for all the files to flush to disk.
    await fileWriter.wait()

    // If there was no result, then we can exit early.
    if (!result) return

    // If there was an error, then we can exit early.
    if ('error' in result) {
      return { error: result.error, duration: Date.now() - start }
    }
  } catch (err) {
    if (!isEarlyExiting) {
      console.error(
        `Error occurred prerendering page "${formatLoggedExportPath(input.exportPath.path)}". Read more: https://nextjs.org/docs/messages/prerender-error`
      )

      // bailoutToCSRError errors should not leak to the user as they are not actionable; they're
      // a framework signal
      if (!isBailoutToCSRError(err)) {
        // A static generation bailout error is a framework signal to fail static generation but
        // and will encode a reason in the error message. If there is a message, we'll print it.
        // Otherwise there's nothing to show as we don't want to leak an error internal error stack to the user.
        // TODO: Always log the full error. ignore-listing will take care of hiding internal stacks.
        if (isStaticGenBailoutError(err)) {
          if (err.message) {
            console.error(`Error: ${err.message}`)
          }
        } else {
          console.error(err)
        }
      }
    }

    return { error: true, duration: Date.now() - start }
  }

  // Notify the parent process that we processed a page (used by the progress activity indicator).
  // Wrap in try/catch: if the IPC channel closed because the pool already propagated a
  // NEXT_EXPORT_ERROR, the send throws ERR_IPC_CHANNEL_CLOSED — treat it as a no-op.
  try {
    process.send?.([3, { type: 'activity' }])
  } catch {
    // Channel already closed; nothing to do.
  }

  // Otherwise we can return the result.
  return {
    ...result,
    duration: Date.now() - start,
    turborepoAccessTraceResult: turborepoAccessTraceResult.serialize(),
  }
}

process.on('unhandledRejection', (err: unknown) => {
  // we don't want to log these errors
  if (isDynamicUsageError(err)) {
    return
  }

  // Suppress errors from concurrent pages when an early exit is in progress.
  if (isEarlyExiting) {
    return
  }

  realConsoleError(err)
})

process.on('rejectionHandled', () => {
  // It is ok to await a Promise late in Next.js as it allows for better
  // prefetching patterns to avoid waterfalls. We ignore logging these.
  // We should've already errored in anyway unhandledRejection.
})

const FATAL_UNHANDLED_NEXT_API_EXIT_CODE = 78

process.on('uncaughtException', (err) => {
  if (isDynamicUsageError(err)) {
    realConsoleError(
      'A Next.js API that uses exceptions to signal framework behavior was uncaught. This suggests improper usage of a Next.js API. The original error is printed below and the build will now exit.'
    )
    realConsoleError(err)
    process.exit(FATAL_UNHANDLED_NEXT_API_EXIT_CODE)
  } else if (isEarlyExiting) {
    // Suppress uncaught exceptions (e.g. ERR_IPC_CHANNEL_CLOSED) from
    // concurrent pages when an early exit is already in progress.
  } else {
    realConsoleError(err)
  }
})
