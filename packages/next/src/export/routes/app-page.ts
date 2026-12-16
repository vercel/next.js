import type { IncomingHttpHeaders, OutgoingHttpHeaders } from 'node:http'
import type { ExportRouteResult } from '../types'
import type { RenderOpts } from '../../server/app-render/types'
import type { NextParsedUrlQuery } from '../../server/request-meta'
import type { RouteCacheMetadata, RouteMetadata } from './types'

import { isDynamicUsageError } from '../helpers/is-dynamic-usage-error'
import {
  NEXT_CACHE_TAGS_HEADER,
  NEXT_META_SUFFIX,
  RSC_SUFFIX,
  RSC_SEGMENTS_DIR_SUFFIX,
  RSC_SEGMENT_SUFFIX,
} from '../../lib/constants'
import { hasNextSupport } from '../../server/ci-info'
import { lazyPrerenderAppPage } from '../../server/route-modules/app-page/module.render'
import {
  parseRequestHeaders,
  type ParsedRequestHeaders,
} from '../../server/route-modules/app-page/parse-request-headers'
import { isBailoutToCSRError } from '../../shared/lib/lazy-dynamic/bailout-to-csr'
import { NEXT_IS_PRERENDER_HEADER } from '../../client/components/app-router-headers'
import type { FetchMetrics } from '../../server/base-http'
import type { WorkStore } from '../../server/app-render/work-async-storage.external'
import type { OpaqueFallbackRouteParams } from '../../server/request/fallback-params'
import { AfterRunner } from '../../server/after/run-with-after'
import type { RequestLifecycleOpts } from '../../server/base-server'
import type { AppSharedContext } from '../../server/app-render/app-render'
import type {
  AppPageModule,
  RouteMatch,
} from '../../server/route-modules/app-page/module'
import { getServerActionRequestMetadata } from '../../server/lib/server-action-request-meta'
import type { MultiFileWriter } from '../../lib/multi-file-writer'
import {
  deflateResumeDataCache,
  stringifyResumeDataCache,
} from '../../server/resume-data-cache/resume-data-cache'
import {
  UNDERSCORE_GLOBAL_ERROR_ROUTE_ENTRY,
  UNDERSCORE_NOT_FOUND_ROUTE_ENTRY,
} from '../../shared/lib/entry-constants'
import {
  AcceptMarkdownError,
  getPageMarkdownExport,
  resolveMarkdown,
  type MarkdownExport,
} from '../../server/lib/accept-markdown'
import { normalizeAppPath } from '../../shared/lib/router/utils/app-paths'

/**
 * Returns the page's `markdown` export when `experimental.acceptMarkdown`
 * alternates are generated for this build.
 */
async function getMarkdownExport(
  renderOpts: RenderOpts,
  page: string
): Promise<MarkdownExport | undefined> {
  if (!renderOpts.experimental.acceptMarkdown) return undefined
  // The export worker spreads the loaded components (including
  // `ComponentMod`) into the render options, but `RenderOpts` doesn't type it.
  const { ComponentMod } = renderOpts as RenderOpts & {
    ComponentMod?: Partial<AppPageModule>
  }
  const loaderTree = ComponentMod?.routeModule?.userland?.loaderTree
  if (!loaderTree) return undefined
  return getPageMarkdownExport(loaderTree, normalizeAppPath(page))
}

function dynamicPageWithMarkdownError(page: string) {
  return new AcceptMarkdownError(
    normalizeAppPath(page),
    `exports \`markdown\` but its HTML is rendered dynamically. Markdown alternates are only supported on fully static, non-revalidating pages.`
  )
}

/**
 * Renders & exports a page associated with the /app directory
 */
export async function exportAppPage(
  initialStatusCode: number,
  requestUrl: string,
  page: string,
  path: string,
  pathname: string,
  query: NextParsedUrlQuery,
  fallbackRouteParams: OpaqueFallbackRouteParams | null,
  partialRenderOpts: Omit<RenderOpts, keyof RequestLifecycleOpts>,
  htmlFilepath: string,
  debugOutput: boolean,
  isDynamicError: boolean,
  fileWriter: MultiFileWriter,
  sharedContext: AppSharedContext,
  routeMatch: RouteMatch,
  routeCache?: RouteCacheMetadata,
  markdownFilepath?: string
): Promise<ExportRouteResult> {
  const afterRunner = new AfterRunner()

  const renderOpts: RenderOpts = {
    ...partialRenderOpts,
    waitUntil: afterRunner.context.waitUntil,
    onClose: afterRunner.context.onClose,
    onAfterTaskError: afterRunner.context.onTaskError,
  }

  let isDefaultNotFound = false
  let isDefaultGlobalError = false
  // If the page is `/_not-found`, then we should update the page to be `/404`.
  if (page === UNDERSCORE_NOT_FOUND_ROUTE_ENTRY) {
    isDefaultNotFound = true
    pathname = '/404'
  }
  // If the page is `/_global-error`, then we should update the page to be `/500`.
  if (page === UNDERSCORE_GLOBAL_ERROR_ROUTE_ENTRY) {
    isDefaultGlobalError = true
    pathname = '/500'
  }

  try {
    const requestHeaders: IncomingHttpHeaders = {}
    const parsedRequestHeaders: ParsedRequestHeaders = parseRequestHeaders(
      requestHeaders,
      {
        isRoutePPREnabled: renderOpts.experimental.isRoutePPREnabled === true,
        previewModeId: renderOpts.previewProps?.previewModeId,
      }
    )
    const result = await lazyPrerenderAppPage(
      initialStatusCode,
      requestUrl,
      pathname,
      query,
      fallbackRouteParams,
      renderOpts,
      sharedContext,
      routeMatch,
      parsedRequestHeaders,
      getServerActionRequestMetadata({ headers: requestHeaders, method: 'GET' })
    )

    if ('error' in result) {
      throw result.error
    }

    const html = result.toUnchunkedString()

    // TODO(after): if we abort a prerender because of an error in an after-callback
    // we should probably communicate that better (and not log the error twice)
    await afterRunner.executeAfter()

    const { metadata } = result
    const {
      flightData,
      cacheControl = { revalidate: false, expire: undefined },
      postponed,
      fetchTags,
      fetchMetrics,
      segmentData,
      prefetchHints,
      renderResumeDataCache,
      hasPendingUi,
    } = metadata

    // Ensure we don't postpone without having PPR enabled.
    if (postponed && !renderOpts.experimental.isRoutePPREnabled) {
      throw new Error('Invariant: page postponed without PPR being enabled')
    }

    if (cacheControl.revalidate === 0) {
      if ((await getMarkdownExport(renderOpts, page)) !== undefined) {
        throw dynamicPageWithMarkdownError(page)
      }
      if (isDynamicError) {
        throw new Error(
          `Page with dynamic = "error" encountered dynamic data method on ${path}.`
        )
      }
      const { staticBailoutInfo = {} } = metadata

      if (debugOutput && staticBailoutInfo?.description) {
        logDynamicUsageWarning({
          path,
          description: staticBailoutInfo.description,
          stack: staticBailoutInfo.stack,
        })
      }

      return { cacheControl, fetchMetrics }
    }

    // If page data isn't available, it means that the page couldn't be rendered
    // properly so long as we don't have unknown route params. When a route doesn't
    // have unknown route params, there will not be any flight data.
    let hasStaticRsc = false

    if (!flightData) {
      if (
        !fallbackRouteParams ||
        fallbackRouteParams.size === 0 ||
        renderOpts.cacheComponents
      ) {
        throw new Error(`Invariant: failed to get page data for ${path}`)
      }
    } else {
      const hasFallbackParams =
        fallbackRouteParams != null && fallbackRouteParams.size > 0
      const shouldWriteRsc =
        !renderOpts.experimental.isRoutePPREnabled ||
        (!postponed && !hasFallbackParams)
      hasStaticRsc = shouldWriteRsc

      // With PPR enabled, we normally skip writing .rsc because it may contain
      // dynamic data. However, for fully static outputs (no postponed state and
      // no fallback params), we can safely emit the route .rsc to support
      // static navigations.
      if (shouldWriteRsc) {
        fileWriter.append(
          htmlFilepath.replace(/\.html$/, RSC_SUFFIX),
          flightData
        )
      }
    }

    let segmentPaths
    if (segmentData) {
      // Emit the per-segment prefetch data. We emit them as separate files
      // so that the cache handler has the option to treat each as a
      // separate entry.
      segmentPaths = []
      const segmentsDir = htmlFilepath.replace(
        /\.html$/,
        RSC_SEGMENTS_DIR_SUFFIX
      )

      for (const [segmentPath, buffer] of segmentData) {
        segmentPaths.push(segmentPath)
        const segmentDataFilePath =
          segmentsDir + segmentPath + RSC_SEGMENT_SUFFIX
        fileWriter.append(segmentDataFilePath, buffer)
      }
    }

    const headers: OutgoingHttpHeaders = { ...metadata.headers }

    // If we're writing the file to disk, we know it's a prerender.
    headers[NEXT_IS_PRERENDER_HEADER] = '1'

    if (fetchTags) {
      headers[NEXT_CACHE_TAGS_HEADER] = fetchTags
    }

    // Writing static HTML to a file.
    fileWriter.append(htmlFilepath, html)

    // Generate the `experimental.acceptMarkdown` alternate. Only successful
    // renders get one: a page that prerenders as a 404, redirect or error
    // keeps that status for every representation.
    const markdownExport = await getMarkdownExport(renderOpts, page)
    const renderStatusCode = metadata.statusCode ?? initialStatusCode
    if (
      markdownExport !== undefined &&
      markdownFilepath &&
      renderStatusCode === 200
    ) {
      if (cacheControl.revalidate !== false) {
        throw new AcceptMarkdownError(
          normalizeAppPath(page),
          `exports \`markdown\` but revalidates (revalidate: ${cacheControl.revalidate}). Markdown alternates are only supported on fully static, non-revalidating pages.`
        )
      }
      const markdown = await resolveMarkdown(
        markdownExport,
        normalizeAppPath(page),
        renderOpts.params ?? {}
      )
      fileWriter.append(markdownFilepath, markdown)
    }

    const isParallelRoute = /\/@\w+/.test(page)
    const statusCode = metadata.statusCode ?? initialStatusCode
    const isNonSuccessfulStatusCode = statusCode > 300

    // When PPR is enabled, we don't always send 200 for routes that have been
    // pregenerated, so use the status reported by the prerender.
    let status: number | undefined = renderOpts.experimental.isRoutePPREnabled
      ? statusCode
      : undefined

    if (isDefaultNotFound) {
      // Override the default /_not-found page status code to 404
      status = 404
    } else if (isDefaultGlobalError) {
      // Override the default /_global-error page status code to 500
      status = 500
    } else if (isNonSuccessfulStatusCode && !isParallelRoute) {
      // Parallel route slots can report 404 without setting the page's status.
      status = statusCode
    }

    // Writing the request metadata to a file.
    const meta: RouteMetadata = {
      status,
      headers,
      postponed,
      segmentPaths,
      prefetchHints,
      routeCache,
    }

    fileWriter.append(
      htmlFilepath.replace(/\.html$/, NEXT_META_SUFFIX),
      JSON.stringify(meta, null, 2)
    )

    let serializedRenderResumeDataCache: string | undefined
    if (renderResumeDataCache) {
      serializedRenderResumeDataCache = await stringifyResumeDataCache(
        renderResumeDataCache,
        renderOpts.cacheComponents
      )
      if (!renderOpts.experimental.disableResumeDataCacheCompression) {
        serializedRenderResumeDataCache = deflateResumeDataCache(
          serializedRenderResumeDataCache
        )
      }
    }

    return {
      // Filter the metadata if the environment does not have next support.
      metadata: hasNextSupport
        ? meta
        : {
            segmentPaths: meta.segmentPaths,
            prefetchHints: meta.prefetchHints,
          },
      hasEmptyStaticShell: Boolean(postponed) && html === '',
      hasPostponed: Boolean(postponed),
      hasPendingUi: hasPendingUi ?? false,
      htmlSize: Buffer.byteLength(html),
      hasStaticRsc,
      cacheControl,
      fetchMetrics,
      renderResumeDataCache: serializedRenderResumeDataCache,
    }
  } catch (err) {
    if (err instanceof AcceptMarkdownError) {
      throw err
    }
    if (!isDynamicUsageError(err)) {
      throw err
    }

    // We should fail rendering if a client side rendering bailout
    // occurred at the page level.
    if (isBailoutToCSRError(err)) {
      throw err
    }

    if ((await getMarkdownExport(renderOpts, page)) !== undefined) {
      throw dynamicPageWithMarkdownError(page)
    }

    let fetchMetrics: FetchMetrics | undefined

    if (debugOutput) {
      // TODO(as-any): pre-existing cast, not yet reviewed
      // eslint-disable-next-line @next/internal/no-as-any
      const store = (renderOpts as any).store as WorkStore
      const { dynamicUsageDescription, dynamicUsageStack } = store
      fetchMetrics = store.fetchMetrics

      logDynamicUsageWarning({
        path,
        description: dynamicUsageDescription ?? '',
        stack: dynamicUsageStack,
      })
    }

    return { cacheControl: { revalidate: 0, expire: undefined }, fetchMetrics }
  }
}

function logDynamicUsageWarning({
  path,
  description,
  stack,
}: {
  path: string
  description: string
  stack?: string
}) {
  const errMessage = new Error(
    `Static generation failed due to dynamic usage on ${path}, reason: ${description}`
  )

  if (stack) {
    errMessage.stack = errMessage.message + stack.substring(stack.indexOf('\n'))
  }

  console.warn(errMessage)
}
