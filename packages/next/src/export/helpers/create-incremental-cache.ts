import path from 'path'
import { IncrementalCache } from '../../server/lib/incremental-cache'
import { hasNextSupport } from '../../server/ci-info'
import { nodeFs } from '../../server/lib/node-fs-methods'
import { interopDefault } from '../../lib/interop-default'
import { formatDynamicImportPath } from '../../lib/format-dynamic-import-path'
import {
  initializeCacheHandlers,
  registerCustomCacheHandlers,
  setCacheHandler,
} from '../../server/use-cache/handlers'

export async function createIncrementalCache({
  cacheHandler,
  cacheMaxMemorySize,
  fetchCacheKeyPrefix,
  distDir,
  dir,
  flushToDisk,
  cacheHandlers,
  requestHeaders,
}: {
  cacheHandler?: string
  cacheMaxMemorySize: number
  fetchCacheKeyPrefix?: string
  distDir: string
  dir: string
  flushToDisk?: boolean
  requestHeaders?: Record<string, string | string[] | undefined>
  cacheHandlers?: Record<string, string | undefined>
}) {
  // Custom cache handler overrides.
  let CacheHandler: any
  if (cacheHandler) {
    CacheHandler = interopDefault(
      await import(formatDynamicImportPath(dir, cacheHandler)).then(
        (mod) => mod.default || mod
      )
    )
  }

  if (cacheHandlers) {
    initializeCacheHandlers(cacheMaxMemorySize)
    await registerCustomCacheHandlers(async () => {
      for (const [kind, handler] of Object.entries(cacheHandlers)) {
        if (!handler) continue

        setCacheHandler(
          kind,
          interopDefault(
            await import(formatDynamicImportPath(dir, handler)).then(
              (mod) => mod.default || mod
            )
          )
        )
      }
    })
  }

  // Set by `next build` and inherited by its static workers. Read here and not in
  // modules that cached functions import, such as patch-fetch: there it would
  // become part of their durable cache keys, which must not change per build.
  const buildStartTime = process.env.__NEXT_BUILD_START_TIME

  let previewProps = {
    previewModeEncryptionKey: '',
    previewModeId: '',
    previewModeSigningKey: '',
  }
  const incrementalCache = new IncrementalCache({
    dev: false,
    requestHeaders: requestHeaders || {},
    flushToDisk,
    maxMemoryCacheSize: cacheMaxMemorySize,
    fetchCacheKeyPrefix,
    previewProps,
    prerenderManifest: {
      version: 4,
      routes: {},
      dynamicRoutes: {},
      notFoundRoutes: [],
    },
    fs: nodeFs,
    serverDistDir: path.join(distDir, 'server'),
    CurCacheHandler: CacheHandler,
    minimalMode: hasNextSupport,
    buildStartTime: buildStartTime ? Number(buildStartTime) : undefined,
  })

  // TODO(as-any): pre-existing cast, not yet reviewed
  // eslint-disable-next-line @next/internal/no-as-any
  ;(globalThis as any).__incrementalCache = incrementalCache

  return incrementalCache
}
