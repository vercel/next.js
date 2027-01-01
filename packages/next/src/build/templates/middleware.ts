import type { AdapterOptions, EdgeHandler } from '../../server/web/adapter'
import '../adapter/setup-node-env.external'
import '../../server/web/globals'

import { adapter } from '../../server/web/adapter'
import { IncrementalCache } from '../../server/lib/incremental-cache'
declare const incrementalCacheHandler: any
// OPTIONAL_IMPORT:incrementalCacheHandler

// Import the userland code.
import * as _mod from 'VAR_USERLAND'
import { edgeInstrumentationOnRequestError } from '../../server/web/globals'
import { isNextRouterError } from '../../client/components/is-next-router-error'
import { toNodeOutgoingHttpHeaders } from '../../server/web/utils'
import type { RequestMeta } from '../../server/request-meta'
import type { __ApiPreviewProps } from '../../server/api-utils'
import { PREVIEW_PROPS_MANIFEST } from '../../shared/lib/constants'

const mod = { ..._mod }

const page: string = 'VAR_DEFINITION_PAGE'
const isProxy = page === '/proxy' || page === '/src/proxy'
const handlerUserland = (isProxy ? mod.proxy : mod.middleware) || mod.default

class ProxyMissingExportError extends Error {
  constructor(message: string) {
    super(message)
    // Stack isn't useful here, remove it considering it spams logs during development.
    this.stack = ''
  }
}

// TODO: This spams logs during development. Find a better way to handle this.
// Removing this will spam "fn is not a function" logs which is worse.
if (typeof handlerUserland !== 'function') {
  throw new ProxyMissingExportError(
    `The ${isProxy ? 'Proxy' : 'Middleware'} file "${page}" must export a function named \`${isProxy ? 'proxy' : 'middleware'}\` or a default function.`
  )
}

// Proxy will only sent out the FetchEvent to next server,
// so load instrumentation module here and track the error inside proxy module.
function errorHandledHandler(fn: AdapterOptions['handler']) {
  return async (...args: Parameters<AdapterOptions['handler']>) => {
    try {
      return await fn(...args)
    } catch (err) {
      // In development, error the navigation API usage in runtime,
      // since it's not allowed to be used in proxy as it's outside of react component tree.
      if (process.env.NODE_ENV !== 'production') {
        if (isNextRouterError(err)) {
          err.message = `Next.js navigation API is not allowed to be used in ${isProxy ? 'Proxy' : 'Middleware'}.`
          throw err
        }
      }
      const req = args[0]
      const url = new URL(req.url)
      const resource = url.pathname + url.search
      await edgeInstrumentationOnRequestError(
        err,
        {
          path: resource,
          method: req.method,
          headers: Object.fromEntries(req.headers.entries()),
        },
        {
          routerKind: 'Pages Router',
          routePath: '/proxy',
          routeType: 'proxy',
          revalidateReason: undefined,
        }
      )

      throw err
    }
  }
}

const internalHandler: EdgeHandler = async (opts) => {
  let emitInstrumentationSpans: (() => void) | undefined
  let requestStartTime: number | undefined
  let previewProps = opts.previewProps
  if (process.env.NEXT_RUNTIME !== 'edge') {
    // This mirrors what `RouteModule#prepare` does for routes
    // edge runtime handles loading instrumentation at the edge adapter level
    requestStartTime = performance.timeOrigin + performance.now()
    const { join, relative } =
      require('node:path') as typeof import('node:path')
    const { ensureInstrumentationRegisteredWithDeferredSpans } =
      require('../../server/lib/router-utils/instrumentation-globals.external') as typeof import('../../server/lib/router-utils/instrumentation-globals.external')
    const absoluteProjectDir = join(
      /* turbopackIgnore: true */
      process.cwd(),
      opts.request.requestMeta?.relativeProjectDir || ''
    )
    const absoluteDistDir = opts.request.requestMeta?.distDir
    const distDir = absoluteDistDir
      ? relative(absoluteProjectDir, absoluteDistDir)
      : process.env.__NEXT_RELATIVE_DIST_DIR || '.next'

    if (!previewProps) {
      const { loadManifestFromRelativePath } =
        require('../../server/load-manifest.external') as typeof import('../../server/load-manifest.external')
      previewProps = loadManifestFromRelativePath<__ApiPreviewProps>({
        projectDir: absoluteProjectDir,
        distDir,
        manifest: `server/${PREVIEW_PROPS_MANIFEST}`,
        shouldCache: process.env.NODE_ENV === 'production',
        handleMissing: true,
      }) as __ApiPreviewProps | undefined
    }

    // When this request registers `instrumentation.ts`, the adapter emits its
    // lifecycle spans inside the middleware span.
    emitInstrumentationSpans =
      await ensureInstrumentationRegisteredWithDeferredSpans(
        absoluteProjectDir,
        distDir
      )
  }

  try {
    return await adapter({
      ...opts,
      IncrementalCache,
      incrementalCacheHandler,
      page,
      handler: errorHandledHandler(handlerUserland),
      emitInstrumentationSpans,
      requestStartTime,
      previewProps,
    })
  } catch (err) {
    // The adapter can throw before it runs the middleware and emits the
    // lifecycle spans (e.g. when the configured cache handler throws). Later
    // requests won't emit them, so emit them here instead (a no-op if they were
    // emitted). Tracing must not replace the adapter's error.
    try {
      emitInstrumentationSpans?.()
    } catch {}
    throw err
  }
}

export async function handler(
  request: Request,
  ctx: {
    waitUntil?: (prom: Promise<void>) => void
    signal?: AbortSignal
    requestMeta?: RequestMeta
  }
): Promise<Response> {
  const result = await internalHandler({
    request: {
      url: request.url,
      method: request.method,
      headers: toNodeOutgoingHttpHeaders(request.headers),
      nextConfig: {
        basePath: process.env.__NEXT_BASE_PATH,
        // TODO(as-any): pre-existing cast, not yet reviewed
        // eslint-disable-next-line @next/internal/no-as-any
        i18n: process.env.__NEXT_I18N_CONFIG as any,
        trailingSlash: Boolean(process.env.__NEXT_TRAILING_SLASH),
        experimental: {
          // TODO(as-any): pre-existing cast, not yet reviewed
          // eslint-disable-next-line @next/internal/no-as-any
          cacheLife: process.env.__NEXT_CACHE_LIFE as any,
          authInterrupts: Boolean(
            process.env.__NEXT_EXPERIMENTAL_AUTH_INTERRUPTS
          ),
          clientParamParsingOrigins:
            // TODO(as-any): pre-existing cast, not yet reviewed
            // eslint-disable-next-line @next/internal/no-as-any
            process.env.__NEXT_CLIENT_PARAM_PARSING_ORIGINS as any,
        },
      },
      page: {
        name: page,
      },
      body:
        request.method !== 'GET' && request.method !== 'HEAD'
          ? (request.body ?? undefined)
          : undefined,
      waitUntil: ctx.waitUntil,
      requestMeta: ctx.requestMeta,
      signal: ctx.signal || new AbortController().signal,
    },
  })

  ctx.waitUntil?.(result.waitUntil)

  return result.response
}

// backwards compat for non-adapter setups
export default internalHandler
