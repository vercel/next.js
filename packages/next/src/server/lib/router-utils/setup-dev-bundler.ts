import type { MiddlewareRoutingConfig } from '../../base-server'
import type { NextConfigComplete } from '../../config-shared'
import type { FilesystemDynamicRoute } from './filesystem'
import type { UnwrapPromise } from '../../../lib/coalesced-function'
import type { PrerenderManifest, RoutesManifest } from '../../../build'
import type { PropagateToWorkersField } from './types'
import type { NextJsHotReloaderInterface } from '../../dev/hot-reloader-types'
import type { AppPageRouteDefinition } from '../../route-definitions/app-page-route-definition'
import type { AppRouteRouteDefinition } from '../../route-definitions/app-route-route-definition'
import type { AppGoRouteRouteDefinition } from '../../route-definitions/app-go-route-route-definition'
import type { LocaleRouteDefinition } from '../../route-definitions/locale-route-definition'

import { createDefineEnv } from '../../../build/swc'
import { installBindings } from '../../../build/swc/install-bindings'
import fs from 'fs'
import path from 'path'
import qs from 'querystring'
import Watchpack from 'next/dist/compiled/watchpack'
import findUp from 'next/dist/compiled/find-up'
import { cyan } from '../../../lib/picocolors'
import { buildCustomRoute } from './filesystem'
import * as Log from '../../../build/output/log'
import { setGlobal } from '../../../trace/shared'
import { setDevTraceFlushEnabled } from '../../../trace/report/to-json'
import type { Telemetry } from '../../../telemetry/storage'
import type { IncomingMessage, ServerResponse } from 'http'
import { createValidFileMatcher } from '../find-page-file'
import {
  EVENT_BUILD_FEATURE_USAGE,
  eventCliSession,
} from '../../../telemetry/events'
import { getSortedRoutes } from '../../../shared/lib/router/utils'
import { sortByPageExts } from '../../../build/sort-by-page-exts'
import { getConventionFileBaseName } from '../../../build/get-convention-file-base-name'
import { normalizeCatchAllRoutes } from './normalize-catchall-routes'
import { verifyAndRunTypeScript } from '../../../lib/verify-typescript-setup'
import { verifyPartytownSetup } from '../../../lib/verify-partytown-setup'
import { getNamedRouteRegex } from '../../../shared/lib/router/utils/route-regex'
import {
  addLocalePrefixToDataRouteRegex,
  buildDataRoute,
} from './build-data-route'
import { getRouteMatcher } from '../../../shared/lib/router/utils/route-matcher'
import { normalizePagePath } from '../../../shared/lib/page-path/normalize-page-path'
import { normalizePathSep } from '../../../shared/lib/page-path/normalize-path-sep'
import { createClientRouterFilter } from '../../../lib/create-client-router-filter'
import { absolutePathToPage } from '../../../shared/lib/page-path/absolute-path-to-page'
import { generateInterceptionRoutesRewrites } from '../../../lib/generate-interception-routes-rewrites'

import {
  CLIENT_STATIC_FILES_PATH,
  DEV_CLIENT_PAGES_MANIFEST,
  DEV_CLIENT_MIDDLEWARE_MANIFEST,
  PHASE_DEVELOPMENT_SERVER,
  TURBOPACK_CLIENT_MIDDLEWARE_MANIFEST,
  ROUTES_MANIFEST,
  PRERENDER_MANIFEST,
  PREVIEW_PROPS_MANIFEST,
  SERVER_DIRECTORY,
} from '../../../shared/lib/constants'

import { getMiddlewareRouteMatcher } from '../../../shared/lib/router/utils/middleware-route-matcher'
import { getGoProxyMatcher } from '../native-proxy-matcher'
import { ensureGoSdkQueued, goSdkOptions } from '../../../lib/go-sdk'

import {
  isMiddlewareFile,
  isProxyFile,
  NestedMiddlewareError,
  isInstrumentationHookFile,
  getPossibleMiddlewareFilenames,
  getPossibleInstrumentationHookFilenames,
} from '../../../build/utils'
import { devPageFiles } from '../../../build/webpack/plugins/next-types-plugin/shared'
import type { LazyRenderServerInstance } from '../router-server'
import { HMR_MESSAGE_SENT_TO_BROWSER } from '../../dev/hot-reloader-types'
import { PAGE_TYPES } from '../../../lib/page-types'
import { generateEncryptionKeyBase64 } from '../../app-render/encryption-utils-server'
import {
  isMetadataRouteFile,
  isStaticMetadataFile,
} from '../../../lib/metadata/is-metadata-route'
import {
  fillStaticMetadataSegment,
  normalizeMetadataPageToRoute,
} from '../../../lib/metadata/get-metadata-route'
import { JsConfigPathsPlugin } from '../../../build/webpack/plugins/jsconfig-paths-plugin'
import { store as consoleStore } from '../../../build/output/store'
import {
  isFileSystemCacheEnabledForDev,
  ModuleBuildError,
} from '../../../shared/lib/turbopack/utils'
import { getDefineEnv } from '../../../build/define-env'
import { TurbopackInternalError } from '../../../shared/lib/turbopack/internal-error'
import { recursiveReadDir } from '../../../lib/recursive-readdir'
import {
  JSON_CONTENT_TYPE_HEADER,
  INSTRUMENTATION_HOOK_FILENAME,
  MIDDLEWARE_FILENAME,
  PROXY_FILENAME,
} from '../../../lib/constants'
import { parseUrl } from '../../../lib/url'
import { isAPIRoute } from '../../../lib/is-api-route'
import { isAppPageRoute } from '../../../lib/is-app-page-route'
import { isAppRouteRoute } from '../../../lib/is-app-route-route'
import { UnmatchedAppPagesError } from '../../../shared/lib/errors/unmatched-app-pages-error'
import { MissingCanonicalInterceptionRoutesError } from '../../../shared/lib/errors/missing-canonical-interception-routes-error'
import { IncompatibleParallelRouteSlotsError } from '../../../shared/lib/errors/incompatible-parallel-route-slots-error'
import { findMissingCanonicalInterceptionRoutes } from '../../../shared/lib/router/utils/interception-routes'
import { getStrictRouteMatchingDefaultWarning } from './strict-route-matching-config'
import {
  createRouteTypesManifest,
  writeRouteTypesManifest,
  writeValidatorFile,
} from './route-types-utils'
import { writeCacheLifeTypes } from './cache-life-type-utils'
import { writeRootParamsTypes } from './root-params-type-utils'
import { serializeAndCoalesce } from './serialize-and-coalesce'
import {
  addSlotIfNew,
  type RouteInfo,
  type SlotInfo,
} from '../../../build/file-classifier'
import {
  normalizeAppPath,
  compareAppPaths,
  selectAppPageEntry,
} from '../../../shared/lib/router/utils/app-paths'
import { ensureLeadingSlash } from '../../../shared/lib/page-path/ensure-leading-slash'
import { Lockfile, type DevServerInfo } from '../../../build/lockfile'
import { deobfuscateText } from '../../../shared/lib/magic-identifier'
import { RouteKind } from '../../route-kind'
import {
  clearServerRuntimeErrors,
  recordServerRuntimeError,
} from '../../mcp/tools/next-instance-error-state'
import { workAsyncStorage } from '../../app-render/work-async-storage.external'

export type SetupOpts = {
  renderServer: LazyRenderServerInstance
  dir: string
  turbo?: boolean
  appDir?: string
  pagesDir?: string
  telemetry: Telemetry
  isCustomServer?: boolean
  fsChecker: UnwrapPromise<
    ReturnType<typeof import('./filesystem').setupFsCheck>
  >
  nextConfig: NextConfigComplete
  port: number
  onDevServerCleanup: ((listener: () => Promise<void>) => void) | undefined
  onDevServerLockAcquired?: () => void
  resetFetch: () => void
  serverFastRefresh?: boolean
  hasVulnerabilityInsight: Promise<boolean>
}

export interface DevRoutesManifest {
  version: number
  caseSensitive: RoutesManifest['caseSensitive']
  basePath: RoutesManifest['basePath']
  rewrites: RoutesManifest['rewrites']
  redirects: RoutesManifest['redirects']
  headers: RoutesManifest['headers']
  onMatchHeaders: RoutesManifest['headers']
  i18n: RoutesManifest['i18n']
  skipProxyUrlNormalize: RoutesManifest['skipProxyUrlNormalize']
}

// The files a route discovery pass runs on: Watchpack's time info entries, or
// for the startup snapshot pass, the snapshot's files without watch times.
type KnownFiles = Map<
  string,
  { timestamp?: number; accuracy?: number } | undefined
>

export type ServerFields = {
  actualMiddlewareFile?: string | undefined
  actualInstrumentationHookFile?: string | undefined
  appPathRoutes?: Record<string, string | string[]>
  middleware?: MiddlewareRoutingConfig
  hasAppNotFound?: boolean
  interceptionRoutes?: ReturnType<
    typeof import('./filesystem').buildCustomRoute
  >[]
  setIsrStatus?: (key: string, value: boolean | undefined) => void
  resetFetch?: () => void
  /**
   * Why proxy.go's static Config is invalid, while it is. Requests then fail
   * with this error instead of running without the proxy.
   */
  goProxyConfigError?: string
}

/**
 * Whether a route has a segment after a catch-all segment, e.g.
 * `/blog/[...slug]/opengraph-image`. A catch-all segment must be the last
 * segment of a route, so such a route can never be matched.
 */
function isNestedInCatchAllSegment(route: string): boolean {
  const segments = route
    .split('/')
    .filter(
      (segment) =>
        segment !== '' &&
        !(segment.startsWith('(') && segment.endsWith(')')) &&
        !segment.startsWith('@')
    )
  const catchAllIndex = segments.findIndex(
    (segment) =>
      (segment.startsWith('[[...') && segment.endsWith(']]')) ||
      (segment.startsWith('[...') && segment.endsWith(']'))
  )
  return catchAllIndex !== -1 && catchAllIndex < segments.length - 1
}

async function verifyTypeScript(opts: SetupOpts) {
  const verifyResult = await verifyAndRunTypeScript({
    dir: opts.dir,
    distDir: opts.nextConfig.distDir,
    strictRouteTypes: Boolean(opts.nextConfig.experimental.strictRouteTypes),
    shouldRunTypeCheck: false,
    tsconfigPath: opts.nextConfig.typescript.tsconfigPath,
    typedRoutes: Boolean(opts.nextConfig.typedRoutes),
    disableStaticImages: opts.nextConfig.images.disableStaticImages,
    hasAppDir: !!opts.appDir,
    hasPagesDir: !!opts.pagesDir,
    appDir: opts.appDir,
    pagesDir: opts.pagesDir,
    useTypeScriptCli: Boolean(opts.nextConfig.experimental.useTypeScriptCli),
  })

  if (verifyResult.version) {
    return true
  }
  return false
}

export async function propagateServerField(
  opts: SetupOpts,
  field: PropagateToWorkersField,
  args: any
) {
  await opts.renderServer?.instance?.propagateServerField(opts.dir, field, args)
}

async function startWatcher(
  opts: SetupOpts & {
    isSrcDir: boolean
  }
) {
  const { nextConfig, appDir, pagesDir, dir, resetFetch } = opts
  const { useFileSystemPublicRoutes } = nextConfig

  const distDir = path.join(opts.dir, opts.nextConfig.distDir)

  setDevTraceFlushEnabled(false)
  setGlobal('distDir', distDir)
  setGlobal('phase', PHASE_DEVELOPMENT_SERVER)

  fs.mkdirSync(distDir, { recursive: true })

  const goSdk = goSdkOptions(dir, distDir, nextConfig)
  if (nextConfig.experimental.goRoutes) {
    await ensureGoSdkQueued(goSdk)
  }

  // Create server info to store in the lockfile itself
  // This allows other processes to discover the running server
  const appUrl =
    process.env.__NEXT_PRIVATE_ORIGIN ?? `http://localhost:${opts.port}`
  const serverInfo: DevServerInfo = {
    pid: process.pid,
    port: opts.port,
    hostname: new URL(appUrl).hostname,
    appUrl,
    startedAt: Date.now(),
  }

  const lockfile = await Lockfile.acquireWithRetriesOrExit(
    path.join(distDir, 'lock'),
    'next dev',
    {
      content: JSON.stringify(serverInfo),
      projectDir: opts.dir,
      relativeDistDir: opts.nextConfig.distDir,
    }
  )

  opts.onDevServerLockAcquired?.()

  const validFileMatcher = createValidFileMatcher(
    nextConfig.pageExtensions,
    appDir
  )

  const serverFields: ServerFields = {}

  // Update logging state once based on next.config.js when initializing
  consoleStore.setState({
    logging: nextConfig.logging !== false,
  })

  const hasInstrumentationInject =
    (nextConfig.instrumentationInject?.length ?? 0) > 0
  // Turbopack reports instrumentation through its entrypoints
  // (turbopack-utils.ts). Webpack has no such list.
  if (hasInstrumentationInject && !opts.turbo) {
    serverFields.actualInstrumentationHookFile = `/${INSTRUMENTATION_HOOK_FILENAME}`
  }

  const pages = pagesDir ? [pagesDir] : []
  const app = appDir ? [appDir] : []
  const directories = [...pages, ...app]

  // Snapshot the route directories. The first route discovery pass runs on
  // this snapshot so requests don't have to wait for Watchpack's initial scan.
  // The read is independent of the bundler, so it overlaps with creating the
  // hot reloader (for Turbopack, waiting for the first entrypoints).
  // Files modified at or after this time may not be reflected in the snapshot.
  const snapshotStartTime = performance.now() + performance.timeOrigin
  const initialFilesPromise = Promise.all(
    directories.map(async (directory) => {
      try {
        return await recursiveReadDir(directory, {
          relativePathnames: false,
        })
      } catch (err: any) {
        // The directory can be removed while the dev server boots. Watchpack
        // reports that as a removal later on.
        if (err.code !== 'ENOENT') throw err
        return []
      }
    })
  ).then((files) => files.flat())
  // Awaited below. Don't report a rejection as unhandled while the hot
  // reloader is still being created.
  initialFilesPromise.catch(() => {})

  const rootDir = pagesDir || appDir
  const files = [
    ...getPossibleMiddlewareFilenames(
      path.join(rootDir!, '..'),
      nextConfig.pageExtensions,
      !!nextConfig.experimental.goRoutes
    ),
    ...getPossibleInstrumentationHookFilenames(
      path.join(rootDir!, '..'),
      nextConfig.pageExtensions
    ),
  ]

  const envFiles = [
    '.env.development.local',
    '.env.local',
    '.env.development',
    '.env',
  ].map((file) => path.join(dir, file))

  files.push(...envFiles)

  // tsconfig/jsconfig paths hot-reloading
  const tsconfigPaths = [
    path.join(dir, 'tsconfig.json'),
    path.join(dir, 'jsconfig.json'),
  ] as const
  files.push(...tsconfigPaths)

  // Start watching right away: Watchpack's initial scan of the project then
  // overlaps with creating the hot reloader instead of delaying requests.
  // Aggregations are only processed once the hot reloader exists (see
  // `handleAggregation` below); until then they are just noted.
  const wp = new Watchpack({
    // Watchpack default is 200ms which adds 200ms of dead time on bootup.
    aggregateTimeout: 5, // Matches webpack-config.ts.
    ignored: (pathname: string) => {
      return (
        !files.some((file) => file.startsWith(pathname)) &&
        !directories.some(
          (d) => pathname.startsWith(d) || d.startsWith(pathname)
        )
      )
    },
  })
  // Test-only: hold back processing Watchpack aggregations until this file
  // exists, so tests can deterministically exercise the snapshot pass and the
  // handoff to Watchpack.
  const watcherReleaseFile =
    process.env.__NEXT_TEST_MODE &&
    process.env.__NEXT_TEST_DEV_WATCHER_HOLD_UNTIL
      ? path.resolve(dir, process.env.__NEXT_TEST_DEV_WATCHER_HOLD_UNTIL)
      : undefined
  let onAggregated: (() => void) | undefined
  let hasPendingAggregation = false
  wp.on('aggregated', () => {
    if (onAggregated) {
      onAggregated()
    } else {
      hasPendingAggregation = true
    }
  })
  // Watchpack reports every file it finds (`startTime: 0`), so files added or
  // removed since the snapshot are caught by its first complete aggregation.
  wp.watch({ directories: [dir], startTime: 0 })

  const hotReloader: NextJsHotReloaderInterface = opts.turbo
    ? await (async () => {
        const createHotReloaderTurbopack = (
          require('../../dev/hot-reloader-turbopack') as typeof import('../../dev/hot-reloader-turbopack')
        ).createHotReloaderTurbopack
        return await createHotReloaderTurbopack(
          opts,
          serverFields,
          distDir,
          resetFetch,
          lockfile,
          opts.serverFastRefresh
        )
      })()
    : await (async () => {
        const HotReloader = process.env.NEXT_RSPACK
          ? (
              require('../../dev/hot-reloader-rspack') as typeof import('../../dev/hot-reloader-rspack')
            ).default
          : (
              require('../../dev/hot-reloader-webpack') as typeof import('../../dev/hot-reloader-webpack')
            ).default
        return new HotReloader(opts.dir, {
          isSrcDir: opts.isSrcDir,
          appDir,
          pagesDir,
          distDir,
          config: opts.nextConfig,
          buildId: 'development',
          encryptionKey: await generateEncryptionKeyBase64({
            isBuild: false,
            distDir,
          }),
          telemetry: opts.telemetry,
          rewrites: opts.fsChecker.rewrites,
          previewProps: opts.fsChecker.previewProps,
          resetFetch,
          lockfile,
          onDevServerCleanup: opts.onDevServerCleanup,
          hasVulnerabilityInsight: opts.hasVulnerabilityInsight,
          hasInstrumentationInject,
        })
      })()

  await hotReloader.start()
  // The bundler has cleaned the output directory. Timed writes can now open
  // the trace file without leaving its descriptor pointed at an unlinked file.
  setDevTraceFlushEnabled(true)

  const distTypesDir = path.join(distDir, 'types')
  await writeRouteTypesManifest(
    {
      appRoutes: {},
      pageRoutes: {},
      layoutRoutes: {},
      appRouteHandlerRoutes: {},
      redirectRoutes: {},
      rewriteRoutes: {},
      appPagePaths: new Set(),
      pagesRouterPagePaths: new Set(),
      layoutPaths: new Set(),
      appRouteHandlers: new Set(),
      pageApiRoutes: new Set(),
      filePathToRoute: new Map(),
      rootParams: new Map(),
    },
    path.join(distTypesDir, 'routes.d.ts'),
    opts.nextConfig
  )

  const routesManifestPath = path.join(distDir, ROUTES_MANIFEST)
  const routesManifest: DevRoutesManifest = {
    version: 3,
    caseSensitive: !!nextConfig.experimental.caseSensitiveRoutes,
    basePath: nextConfig.basePath,
    rewrites: opts.fsChecker.rewrites,
    redirects: opts.fsChecker.redirects,
    headers: opts.fsChecker.headers,
    onMatchHeaders: opts.fsChecker.onMatchHeaders,
    i18n: nextConfig.i18n || undefined,
    skipProxyUrlNormalize: nextConfig.skipProxyUrlNormalize,
  }
  fs.writeFileSync(routesManifestPath, JSON.stringify(routesManifest))

  const previewPropsManifestPath = path.join(
    distDir,
    SERVER_DIRECTORY,
    PREVIEW_PROPS_MANIFEST
  )
  fs.mkdirSync(path.join(distDir, SERVER_DIRECTORY), { recursive: true })
  fs.writeFileSync(
    previewPropsManifestPath,
    JSON.stringify(opts.fsChecker.previewProps, null, 2)
  )

  const prerenderManifest: Omit<PrerenderManifest, 'preview'> = {
    version: 4,
    routes: {},
    dynamicRoutes: {},
    notFoundRoutes: [],
    // Technically required in the manifest type, but we don't provide it here
    // preview: ...
  }
  const prerenderManifestPath = path.join(distDir, PRERENDER_MANIFEST)
  fs.writeFileSync(
    prerenderManifestPath,
    JSON.stringify(prerenderManifest, null, 2)
  )

  if (opts.nextConfig.experimental.nextScriptWorkers) {
    await verifyPartytownSetup(
      opts.dir,
      path.join(distDir, CLIENT_STATIC_FILES_PATH)
    )
  }

  opts.fsChecker.ensureCallback(async function ensure(item) {
    const definition = item.route
    // FsOutput also includes static assets, which do not need compilation.
    if (!definition) return

    // Static-info lookup needs the concrete grouped or parallel app path to
    // discover segment configuration such as `runtime = 'edge'`.
    await hotReloader.ensurePage({
      clientOnly: false,
      page: definition.page,
      isApp: item.type === 'appFile',
      definition,
      url: item.requestPath,
    })
  })

  let resolved = false
  let prevSortedRoutes: string[] = []
  let hasComputedSortedRoutes = false

  const initialFiles = await initialFilesPromise
  const initialPageFiles = initialFiles.filter(validFileMatcher.isPageFile)

  await new Promise<void>(async (resolve, reject) => {
    if (initialFiles.length === 0) {
      // Watchpack doesn't emit an event when all route directories are empty.
      resolve()
      resolved = true
    }

    let nestedMiddleware: string[] = []

    const fileWatchTimes = new Map()
    let enabledTypeScript = await verifyTypeScript(opts)
    let previousClientRouterFilters: any
    let previousConflictingPagePaths: Set<string> = new Set()
    let previousRouteMatchingErrors: string | null = null
    let hadInitialScan = false
    let previousDuplicatePagePaths: Set<string> = new Set()
    // The interception rewrites generated by the previous watcher pass. They are
    // removed from `fsChecker.rewrites.beforeFiles` before the current set is
    // added, so the rewrites are regenerated rather than accumulated.
    let previousInterceptionRoutes: Set<ReturnType<typeof buildCustomRoute>> =
      new Set()

    const routeTypesFilePath = path.join(distDir, 'types', 'routes.d.ts')
    const validatorFilePath = path.join(distDir, 'types', 'validator.ts')

    // Files with a timestamp at or after this point are treated as changed.
    // Files Next.js itself writes while booting (e.g. `next-env.d.ts`) are
    // handled by the bootstrap and must not count as changes.
    const initialWatchTime = performance.now() + performance.timeOrigin
    // Watchpack's initial scan is only considered complete once it observed
    // the files found by the snapshot above. After this deadline, the next
    // aggregation is processed even if some snapshot files are still missing.
    const initialScanDeadline = initialWatchTime + 30_000

    // Whether a file takes part in route discovery. Everything else that
    // Watchpack reports only has its watch time recorded.
    const filesSet = new Set(files)
    const isWatchedFile = (fileName: string) =>
      filesSet.has(fileName) || directories.some((d) => fileName.startsWith(d))
    const isRouteDiscoveryInput = (fileName: string) =>
      filesSet.has(fileName) ||
      (directories.some((d) => fileName.startsWith(d)) &&
        validFileMatcher.isPageFile(fileName))

    // The route discovery inputs at startup: the route directory snapshot
    // plus the root-level files (proxy/middleware, instrumentation, env,
    // tsconfig/jsconfig) that exist. `undefined` when there is no snapshot
    // pass, in which case Watchpack's first aggregation is the initial pass.
    let snapshotInputs: Set<string> | undefined
    let hadWatchpackInitialScan = false

    // A Watchpack aggregation needs a new pass unless it reports exactly the
    // inputs of the snapshot pass, none of them modified since the snapshot.
    const matchesSnapshot = (knownFiles: KnownFiles) => {
      if (!snapshotInputs) return false
      let count = 0
      for (const [fileName, meta] of knownFiles) {
        if (!isRouteDiscoveryInput(fileName)) continue
        const timestamp = meta?.timestamp
        // Conservative: a file that may have been modified after the snapshot
        // was taken (allowing for the filesystem's timestamp accuracy), or
        // an entry without a timestamp (e.g. a directory), needs a full pass.
        if (
          !snapshotInputs.has(fileName) ||
          timestamp === undefined ||
          timestamp + (meta?.accuracy ?? 2000) >= snapshotStartTime
        ) {
          return false
        }
        count++
      }
      return count === snapshotInputs.size
    }

    // The watched entries reported by Watchpack (removed files excluded) at
    // the last route discovery pass that completed, or `undefined` when the
    // next aggregation needs a full pass. Each entry records whether it was a
    // file, since a file and a directory can share a path. A full pass
    // recomputes every route, which takes hundreds of milliseconds in large
    // apps and blocks the event loop.
    let lastPassFiles: Map<string, boolean> | undefined

    const getWatchedFiles = (knownFiles: KnownFiles) => {
      const watchedFiles = new Map<string, boolean>()
      for (const [fileName, meta] of knownFiles) {
        if (meta && isWatchedFile(fileName)) {
          // Watchpack only reports a timestamp for files.
          watchedFiles.set(fileName, meta.timestamp !== undefined)
        }
      }
      return watchedFiles
    }

    // The files whose contents route discovery reads: the root-level files
    // (proxy/middleware matchers, env and tsconfig/jsconfig files, and, to
    // keep them together, instrumentation) and metadata route files
    // (`generateSitemaps`/`generateImageMetadata`). With Go routes, a changed
    // `.go` file also needs a pass, which adds the nextjs.org/go requirement
    // to go.mod. Every other file only takes part through its path.
    const isContentInput = (fileName: string) =>
      filesSet.has(fileName) ||
      validFileMatcher.isMetadataFile(fileName) ||
      (!!nextConfig.experimental.goRoutes && fileName.endsWith('.go'))

    // Whether the last pass's results still stand: Watchpack reports the same
    // files and directories as then, and none of the changed files is read by
    // route discovery. E.g. editing a component, a page's contents or a
    // stylesheet. `exportPathMap` is user code that may depend on more than
    // file paths, so it always gets a full pass.
    const canReuseLastPass = (
      knownFiles: KnownFiles,
      watchedFiles: Map<string, boolean>
    ) => {
      if (
        typeof nextConfig.exportPathMap === 'function' ||
        !lastPassFiles ||
        lastPassFiles.size !== watchedFiles.size
      ) {
        return false
      }
      for (const [fileName, isFile] of watchedFiles) {
        if (lastPassFiles.get(fileName) !== isFile) {
          return false
        }
        if (
          knownFiles.get(fileName)?.timestamp !==
            fileWatchTimes.get(fileName) &&
          isContentInput(fileName)
        ) {
          return false
        }
      }
      return true
    }

    // Records the watch times a full pass would have recorded, so later
    // aggregations detect changes relative to this one.
    const recordWatchTimes = (knownFiles: KnownFiles) => {
      for (const [fileName, meta] of knownFiles) {
        if (isWatchedFile(fileName)) {
          fileWatchTimes.set(fileName, meta?.timestamp)
        }
      }
    }

    // One route discovery pass over `knownFiles`. The snapshot pass runs
    // before Watchpack reported anything: its entries carry no watch times, so
    // it doesn't record them or detect changes; Watchpack's first aggregation
    // does that, as it would for the initial pass.
    async function processRouteFiles(
      knownFiles: KnownFiles,
      isSnapshotPass: boolean
    ) {
      const isInitialScan = !hadInitialScan
      let writeEnvDefinitions = false
      let typescriptStatusFromLastAggregation = enabledTypeScript
      let middlewareEntry: MiddlewareRoutingConfig | undefined
      const routedPages: string[] = []
      // Mirrors `routedPages` for constant-time lookups.
      const routedPagesSet = new Set<string>()
      hadInitialScan = true
      // Set again once this pass completes. A pass that fails, or one that is
      // still running, can't be reused. Passes never overlap: aggregations go
      // through `serializeAndCoalesce`, and the startup passes run before it.
      lastPassFiles = undefined
      const watchedFiles = isSnapshotPass
        ? undefined
        : getWatchedFiles(knownFiles)

      const appPaths: Record<string, string[]> = {}
      const defaultAppPaths = new Set<string>()
      const pageNameSet = new Set<string>()
      const conflictingAppPagePaths = new Set<string>()
      const duplicatePagePaths = new Set<string>()
      const appPageFilePaths = new Map<string, string>()
      const appRouteFilePaths = new Map<string, string>()
      const parallelRouteLayoutFiles = new Map<string, string>()
      const pagesPageFilePaths = new Map<string, string>()
      const appRouteHandlers: Array<RouteInfo & { page: string }> = []
      const pageApiRoutes: RouteInfo[] = []
      const pageRoutes: RouteInfo[] = []
      const appRoutes: RouteInfo[] = []
      const layoutRoutes: RouteInfo[] = []
      const slots: SlotInfo[] = []

      let envFileChange = false
      let goFileChange = false
      let clientRouterFiltersChange = false
      let tsconfigChange = false
      let conflictingPageChange = 0
      let hasRootAppNotFound = false

      const { appFiles, pageFiles, staticMetadataFiles } = opts.fsChecker

      appFiles.clear()
      pageFiles.clear()
      staticMetadataFiles.clear()
      devPageFiles.clear()

      const sortedKnownFiles: string[] = [...knownFiles.keys()].sort(
        sortByPageExts(nextConfig.pageExtensions)
      )

      let proxyFilePath: string | undefined
      let middlewareFilePath: string | undefined

      for (const fileName of sortedKnownFiles) {
        if (!isWatchedFile(fileName)) {
          continue
        }

        const { base: fileBase, dir: fileDir } = path.parse(fileName)
        const fileBaseName = getConventionFileBaseName(fileBase)

        const isAtConventionLevel =
          fileDir === dir || fileDir === path.join(dir, 'src')

        if (isAtConventionLevel && fileBaseName === MIDDLEWARE_FILENAME) {
          middlewareFilePath = fileName
        }
        if (isAtConventionLevel && fileBaseName === PROXY_FILENAME) {
          // A Go proxy cannot be combined with a JavaScript one. Multiple
          // JavaScript Proxy files keep resolving to the last one.
          if (
            proxyFilePath &&
            (proxyFilePath.endsWith('.go') || fileName.endsWith('.go'))
          )
            throw new Error(
              `Multiple Proxy files detected: "./${normalizePathSep(path.relative(dir, proxyFilePath))}" and "./${normalizePathSep(path.relative(dir, fileName))}". Remove one of these files; Next.js supports a single Proxy file.`
            )
          proxyFilePath = fileName
        }

        if (middlewareFilePath) {
          if (proxyFilePath) {
            const cwd = process.cwd()

            throw new Error(
              `Both ${MIDDLEWARE_FILENAME} file "./${path.relative(cwd, middlewareFilePath)}" and ${PROXY_FILENAME} file "./${path.relative(cwd, proxyFilePath)}" are detected. Please use "./${path.relative(cwd, proxyFilePath)}" only. Learn more: https://nextjs.org/docs/messages/middleware-to-proxy`
            )
          }
          Log.warnOnce(
            `The "${MIDDLEWARE_FILENAME}" file convention is deprecated. Please use "${PROXY_FILENAME}" instead.\n\n` +
              `  To migrate automatically, run:\n` +
              `  npx @next/codemod@canary middleware-to-proxy .\n\n` +
              `  Learn more: https://nextjs.org/docs/messages/middleware-to-proxy`
          )
        }

        const meta = knownFiles.get(fileName)

        let fileChanged = false
        if (!isSnapshotPass) {
          const watchTime = fileWatchTimes.get(fileName)
          const nextWatchTime = meta?.timestamp
          // If the file is showing up for the first time or the meta.timestamp is changed since last time
          // Files that were created before we started watching are not considered changed.
          // If any file was created by Next.js while booting, we assume those changes
          // are handled in the bootstrap phase.
          // Files that existed before we booted should be handled during bootstrapping.
          fileChanged =
            (watchTime === undefined &&
              (nextWatchTime === undefined ||
                nextWatchTime >= initialWatchTime)) ||
            (watchTime && watchTime !== nextWatchTime)
          fileWatchTimes.set(fileName, nextWatchTime)
        }

        if (fileChanged && fileName.endsWith('.go')) {
          goFileChange = true
        }

        if (envFiles.includes(fileName)) {
          if (fileChanged) {
            envFileChange = true
          }
          continue
        }

        if (tsconfigPaths.includes(fileName)) {
          if (fileName.endsWith('tsconfig.json')) {
            enabledTypeScript = true
          }
          if (fileChanged) {
            tsconfigChange = true
          }
          continue
        }

        const fileExists = fs.existsSync(fileName)
        if (
          (!validFileMatcher.isPageFile(fileName) &&
            !(isAtConventionLevel && fileBase === 'proxy.go')) ||
          (meta?.accuracy === undefined && !fileExists)
        ) {
          continue
        }
        if (fileExists) {
          try {
            if (!fs.statSync(fileName).isFile()) {
              continue
            }
          } catch {
            continue
          }
        }

        const isAppPath = Boolean(
          appDir &&
          normalizePathSep(fileName).startsWith(normalizePathSep(appDir) + '/')
        )
        const isPagePath = Boolean(
          pagesDir &&
          normalizePathSep(fileName).startsWith(
            normalizePathSep(pagesDir) + '/'
          )
        )

        // Proxy/middleware and instrumentation files can only be one of the
        // root-level candidates in `files`; route directory files never are.
        const rootFile = filesSet.has(fileName)
          ? absolutePathToPage(fileName, {
              dir: dir,
              extensions:
                fileBase === 'proxy.go' ? ['go'] : nextConfig.pageExtensions,
              keepIndex: false,
              pagesType: PAGE_TYPES.ROOT,
            })
          : undefined

        if (rootFile !== undefined && isMiddlewareFile(rootFile)) {
          const getStaticInfoIncludingLayouts = (
            require('../../../build/get-static-info-including-layouts') as typeof import('../../../build/get-static-info-including-layouts')
          ).getStaticInfoIncludingLayouts
          const staticInfo = await getStaticInfoIncludingLayouts({
            pageFilePath: fileName,
            config: nextConfig,
            appDir: appDir,
            page: rootFile,
            isDev: true,
            isInsideAppDir: isAppPath,
            pageExtensions: nextConfig.pageExtensions,
          })
          if (nextConfig.output === 'export') {
            Log.error(
              'Middleware cannot be used with "output: export". See more info here: https://nextjs.org/docs/advanced-features/static-html-export'
            )
            continue
          }
          serverFields.actualMiddlewareFile = rootFile

          await propagateServerField(
            opts,
            'actualMiddlewareFile',
            serverFields.actualMiddlewareFile
          )
          middlewareEntry = {
            page: '/',
            // proxy.go matchers come from Turbopack's compiled descriptor (see
            // loadNativeMiddleware); keep them across file system events.
            matchers: (fileBase === 'proxy.go' &&
            serverFields.middleware?.runtime === 'go'
              ? serverFields.middleware.matchers
              : staticInfo.middleware?.matchers) || [
              { regexp: '^/.*$', originalSource: '/:path*' },
            ],
            ...(fileBase === 'proxy.go'
              ? { runtime: 'go', nativeEntry: 'middleware.native.json' }
              : {
                  runtime:
                    staticInfo.runtime === 'nodejs' || isProxyFile(rootFile)
                      ? 'nodejs'
                      : 'edge',
                }),
          }
          continue
        }
        if (rootFile !== undefined && isInstrumentationHookFile(rootFile)) {
          serverFields.actualInstrumentationHookFile = rootFile
          await propagateServerField(
            opts,
            'actualInstrumentationHookFile',
            serverFields.actualInstrumentationHookFile
          )
          continue
        }

        if (fileName.endsWith('.ts') || fileName.endsWith('.tsx')) {
          enabledTypeScript = true
        }

        if (!(isAppPath || isPagePath)) {
          continue
        }

        // Collect all current filenames for the TS plugin to use
        devPageFiles.add(fileName)

        let pageName = absolutePathToPage(fileName, {
          dir: isAppPath ? appDir! : pagesDir!,
          extensions:
            fileName.endsWith('route.go') && isAppPath
              ? ['go']
              : nextConfig.pageExtensions,
          keepIndex: isAppPath,
          pagesType: isAppPath ? PAGE_TYPES.APP : PAGE_TYPES.PAGES,
        })

        if (
          isAppPath &&
          appDir &&
          isMetadataRouteFile(
            fileName.replace(appDir, ''),
            nextConfig.pageExtensions,
            true
          )
        ) {
          const getPageStaticInfo = (
            require('../../../build/analysis/get-page-static-info') as typeof import('../../../build/analysis/get-page-static-info')
          ).getPageStaticInfo
          const staticInfo = await getPageStaticInfo({
            pageFilePath: fileName,
            nextConfig: {},
            page: pageName,
            isDev: true,
            pageType: PAGE_TYPES.APP,
          })

          pageName = normalizeMetadataPageToRoute(
            pageName,
            !!(staticInfo.generateSitemaps || staticInfo.generateImageMetadata)
          )
        }

        if (
          !isAppPath &&
          pageName.startsWith('/api/') &&
          nextConfig.output === 'export'
        ) {
          Log.error(
            'API Routes cannot be used with "output: export". See more info here: https://nextjs.org/docs/advanced-features/static-html-export'
          )
          continue
        }

        if (isAppPath) {
          // Track root not-found
          if (validFileMatcher.isRootNotFound(fileName)) {
            hasRootAppNotFound = true
            continue
          }

          const normalizedPageName = normalizePathSep(pageName)

          // Skip files/directories starting with `_` in the app directory
          if (normalizedPageName.includes('/_')) continue

          // Record parallel route slots
          addSlotIfNew(slots, normalizedPageName)

          // Handle layouts separately - they don't get added to appPaths
          if (validFileMatcher.isAppLayoutPage(fileName)) {
            const layoutPath =
              normalizedPageName
                .replace(/%5F/g, '_')
                .replace(/\/layout$/, '') || '/'
            parallelRouteLayoutFiles.set(layoutPath, fileName)
            const layoutRoute = ensureLeadingSlash(
              normalizeAppPath(normalizedPageName).replace(/\/layout$/, '')
            )
            layoutRoutes.push({ route: layoutRoute, filePath: fileName })
            continue
          }

          if (validFileMatcher.isAppDefaultPage(fileName)) {
            defaultAppPaths.add(normalizedPageName.replace(/%5F/g, '_'))
            continue
          }

          // Skip non-router pages (loading.tsx, error.tsx, etc.)
          if (!validFileMatcher.isAppRouterPage(fileName)) continue

          const originalPageName = pageName
          pageName = normalizeAppPath(pageName).replace(/%5F/g, '_')
          const appRoute = normalizePathSep(pageName)
          const appPath = opts.turbo
            ? originalPageName.replace(/%5F/g, '_')
            : originalPageName

          if (!appPaths[pageName]) {
            appPaths[pageName] = []
          }
          appPaths[pageName].push(appPath)
          appRouteFilePaths.set(appPath, fileName)

          if (useFileSystemPublicRoutes) {
            if (appDir && isStaticMetadataFile(fileName.replace(appDir, ''))) {
              const segment = path.posix.dirname(pageName)
              const lastSegment = path.posix.basename(pageName)
              const normalizedPath = fillStaticMetadataSegment(
                segment,
                lastSegment
              )
              staticMetadataFiles.set(normalizedPath, fileName)
            } else {
              appFiles.add(pageName)
            }
          }

          const routeEntry = { route: appRoute, filePath: fileName }
          if (isAppRouteRoute(appPath)) {
            appRouteHandlers.push({ ...routeEntry, page: appPath })
          } else {
            appRoutes.push(routeEntry)
          }

          if (routedPagesSet.has(pageName)) continue
        } else {
          // Pages router
          const existingPageFilePath = pagesPageFilePaths.get(pageName)
          if (pagesDir && existingPageFilePath) {
            duplicatePagePaths.add(pageName)

            if (!previousDuplicatePagePaths.has(pageName)) {
              const existingPagePath = normalizePathSep(
                path.join(
                  'pages',
                  path.relative(pagesDir, existingPageFilePath)
                )
              )
              const duplicatePagePath = normalizePathSep(
                path.join('pages', path.relative(pagesDir, fileName))
              )

              Log.warn(
                `Duplicate page detected. ${cyan(
                  existingPagePath
                )} and ${cyan(duplicatePagePath)} both resolve to ${cyan(
                  pageName
                )}.`
              )
            }
          }

          if (useFileSystemPublicRoutes) {
            pageFiles.add(pageName)
            opts.fsChecker.nextDataRoutes.add(pageName)
          }

          const route = normalizePathSep(pageName)
          const routeEntry = { route, filePath: fileName }
          if (isAPIRoute(pageName)) {
            pageApiRoutes.push(routeEntry)
          } else {
            pageRoutes.push(routeEntry)
          }
        }

        // Record pages
        if (isAppPath) {
          appPageFilePaths.set(pageName, fileName)
        } else {
          pagesPageFilePaths.set(pageName, fileName)
        }

        if (appDir && pageNameSet.has(pageName)) {
          conflictingAppPagePaths.add(pageName)
        } else {
          pageNameSet.add(pageName)
        }

        /**
         * If there is a middleware that is not declared in the root we will
         * warn without adding it so it doesn't make its way into the system.
         */
        if (/[\\\\/]_middleware$/.test(pageName)) {
          nestedMiddleware.push(pageName)
          continue
        }

        routedPages.push(pageName)
        routedPagesSet.add(pageName)
      }

      const numConflicting = conflictingAppPagePaths.size
      conflictingPageChange = numConflicting - previousConflictingPagePaths.size

      if (conflictingPageChange !== 0) {
        if (numConflicting > 0) {
          let errorMessage = `Conflicting app and page file${
            numConflicting === 1 ? ' was' : 's were'
          } found, please remove the conflicting files to continue:\n`

          for (const p of conflictingAppPagePaths) {
            const appPath = path.relative(dir, appPageFilePaths.get(p)!)
            const pagesPath = path.relative(dir, pagesPageFilePaths.get(p)!)
            errorMessage += `  "${pagesPath}" - "${appPath}"\n`
          }
          hotReloader.setHmrServerError(new Error(errorMessage))
        } else if (numConflicting === 0) {
          hotReloader.clearHmrServerError()
        }
      }

      previousConflictingPagePaths = conflictingAppPagePaths
      previousDuplicatePagePaths = duplicatePagePaths

      let clientRouterFilters: any
      if (nextConfig.experimental.clientRouterFilter) {
        clientRouterFilters = createClientRouterFilter(
          Object.keys(appPaths),
          nextConfig.experimental.clientRouterFilterRedirects
            ? (opts.fsChecker.originalRedirects || []).filter(
                (r) => !r.internal
              )
            : [],
          nextConfig.experimental.clientRouterFilterAllowedRate
        )

        if (
          !previousClientRouterFilters ||
          JSON.stringify(previousClientRouterFilters) !==
            JSON.stringify(clientRouterFilters)
        ) {
          clientRouterFiltersChange = true
          previousClientRouterFilters = clientRouterFilters
        }
      }

      // A Go route or Proxy file can start importing nextjs.org/go after startup.
      // Add the go.mod requirement before it is compiled; Turbopack tracks
      // go.mod. Other Go sources are covered when Turbopack recompiles the
      // endpoints that import them (see the hot reloader).
      if (goFileChange && nextConfig.experimental.goRoutes) {
        void ensureGoSdkQueued(goSdk)
      }

      // Also set on the initial scan, so that typed env definitions exist
      // from startup.
      if (envFileChange || isInitialScan) {
        writeEnvDefinitions = true
      }

      if (envFileChange || clientRouterFiltersChange || tsconfigChange) {
        if (envFileChange) {
          await propagateServerField(opts, 'loadEnvConfig', [
            { dev: true, forceReload: true },
          ])
        }

        if (hotReloader.turbopackProject) {
          const hasRewrites =
            opts.fsChecker.rewrites.afterFiles.length > 0 ||
            opts.fsChecker.rewrites.beforeFiles.length > 0 ||
            opts.fsChecker.rewrites.fallback.length > 0

          await hotReloader.turbopackProject.update({
            defineEnv: createDefineEnv({
              isTurbopack: true,
              clientRouterFilters,
              config: nextConfig,
              dev: true,
              distDir,
              fetchCacheKeyPrefix:
                opts.nextConfig.experimental.fetchCacheKeyPrefix,
              hasRewrites,
              // TODO: Implement
              middlewareMatchers: undefined,
              projectPath: opts.dir,
              rewrites: opts.fsChecker.rewrites,
            }),
          })
        } else {
          let tsconfigResult:
            | UnwrapPromise<
                ReturnType<
                  typeof import('../../../build/load-jsconfig').default
                >
              >
            | undefined
          // This is not relevant for Turbopack because tsconfig/jsconfig is handled internally.
          if (tsconfigChange) {
            try {
              const loadJsConfig = (
                require('../../../build/load-jsconfig') as typeof import('../../../build/load-jsconfig')
              ).default
              tsconfigResult = await loadJsConfig(dir, nextConfig)
            } catch (_) {
              /* do we want to log if there are syntax errors in tsconfig while editing? */
            }
          }

          hotReloader.activeWebpackConfigs?.forEach((config, idx) => {
            const isClient = idx === 0
            const isNodeServer = idx === 1
            const isEdgeServer = idx === 2
            const hasRewrites =
              opts.fsChecker.rewrites.afterFiles.length > 0 ||
              opts.fsChecker.rewrites.beforeFiles.length > 0 ||
              opts.fsChecker.rewrites.fallback.length > 0

            if (tsconfigChange) {
              config.resolve?.plugins?.forEach((plugin: any) => {
                // look for the JsConfigPathsPlugin and update with
                // the latest paths/baseUrl config
                if (plugin instanceof JsConfigPathsPlugin && tsconfigResult) {
                  const { resolvedBaseUrl, jsConfig } = tsconfigResult
                  const currentResolvedBaseUrl = plugin.resolvedBaseUrl
                  const resolvedUrlIndex = config.resolve?.modules?.findIndex(
                    (item) => item === currentResolvedBaseUrl?.baseUrl
                  )

                  if (resolvedBaseUrl) {
                    if (
                      resolvedBaseUrl.baseUrl !==
                      currentResolvedBaseUrl?.baseUrl
                    ) {
                      // remove old baseUrl and add new one
                      if (resolvedUrlIndex && resolvedUrlIndex > -1) {
                        config.resolve?.modules?.splice(resolvedUrlIndex, 1)
                      }

                      // If the resolvedBaseUrl is implicit we only remove the previous value.
                      // Only add the baseUrl if it's explicitly set in tsconfig/jsconfig
                      if (!resolvedBaseUrl.isImplicit) {
                        config.resolve?.modules?.push(resolvedBaseUrl.baseUrl)
                      }
                    }
                  }

                  if (jsConfig?.compilerOptions?.paths && resolvedBaseUrl) {
                    Object.keys(plugin.paths).forEach((key) => {
                      delete plugin.paths[key]
                    })
                    Object.assign(plugin.paths, jsConfig.compilerOptions.paths)
                    plugin.resolvedBaseUrl = resolvedBaseUrl
                  }
                }
              })
            }

            if (envFileChange || clientRouterFiltersChange) {
              config.plugins?.forEach((plugin: any) => {
                // we look for the DefinePlugin definitions so we can
                // update them on the active compilers
                if (
                  plugin &&
                  typeof plugin.definitions === 'object' &&
                  plugin.definitions.__NEXT_DEFINE_ENV
                ) {
                  const newDefine = getDefineEnv({
                    isTurbopack: false,
                    clientRouterFilters,
                    config: nextConfig,
                    dev: true,
                    distDir,
                    fetchCacheKeyPrefix:
                      opts.nextConfig.experimental.fetchCacheKeyPrefix,
                    hasRewrites,
                    isClient,
                    isEdgeServer,
                    isNodeServer,
                    middlewareMatchers: undefined,
                    projectPath: opts.dir,
                    rewrites: opts.fsChecker.rewrites,
                  })

                  Object.keys(plugin.definitions).forEach((key) => {
                    if (!(key in newDefine)) {
                      delete plugin.definitions[key]
                    }
                  })
                  Object.assign(plugin.definitions, newDefine)
                }
              })
            }
          })
        }
        await hotReloader.invalidate({
          // A router-filter change only requires the updated define to be
          // compiled into the bundles; unlike env, it can't affect rendered
          // output or cached data.
          reloadAfterInvalidation: envFileChange,
        })
      }

      if (nestedMiddleware.length > 0) {
        Log.error(
          new NestedMiddlewareError(
            nestedMiddleware,
            dir,
            (pagesDir || appDir)!
          ).message
        )
        nestedMiddleware = []
      }

      // appPaths intentionally contains both pages and route handlers. The
      // removed matcher providers classified those entries independently, so
      // isolate pages before catch-all normalization and definition creation.
      const appPagePaths: Record<string, string[]> = {}
      for (const [route, routeAppPaths] of Object.entries(appPaths)) {
        const pageAppPaths = routeAppPaths.filter(isAppPageRoute)
        if (pageAppPaths.length > 0) {
          appPagePaths[route] = pageAppPaths
        }
      }

      const { unmatchedAppPages, incompatibleParallelRouteSlots } =
        normalizeCatchAllRoutes(appPagePaths, undefined, {
          strictRouteMatching: nextConfig.experimental.strictRouteMatching,
          defaultAppPaths,
        })
      const missingCanonicalInterceptionRoutes = nextConfig.experimental
        .strictRouteMatching
        ? findMissingCanonicalInterceptionRoutes(appPagePaths)
        : []
      const routeMatchingErrors: Error[] = []
      if (missingCanonicalInterceptionRoutes.length > 0) {
        routeMatchingErrors.push(
          new MissingCanonicalInterceptionRoutesError(
            missingCanonicalInterceptionRoutes
          )
        )
      }
      if (incompatibleParallelRouteSlots.length > 0) {
        routeMatchingErrors.push(
          new IncompatibleParallelRouteSlotsError(
            incompatibleParallelRouteSlots.map((incompatibleRoute) => ({
              ...incompatibleRoute,
              layoutFile: path.relative(
                dir,
                parallelRouteLayoutFiles.get(incompatibleRoute.layoutPath) ??
                  path.join(appDir!, incompatibleRoute.layoutPath, 'layout')
              ),
            }))
          )
        )
      }
      if (unmatchedAppPages.length > 0) {
        routeMatchingErrors.push(
          new UnmatchedAppPagesError(
            unmatchedAppPages.map((appPath) => {
              const filePath = appRouteFilePaths.get(appPath)
              return filePath
                ? normalizePathSep(path.relative(dir, filePath))
                : appPath
            })
          )
        )
      }
      const routeMatchingError = routeMatchingErrors[0] ?? null
      const routeMatchingErrorsKey =
        routeMatchingErrors.map((error) => error.message).join('\n\n') || null
      if (
        numConflicting === 0 &&
        routeMatchingErrorsKey !== null &&
        routeMatchingErrorsKey !== previousRouteMatchingErrors
      ) {
        for (const error of routeMatchingErrors) {
          Log.error(error.message)
        }
        const warning = getStrictRouteMatchingDefaultWarning(nextConfig)
        if (warning) {
          Log.warnOnce(warning)
        }
      }
      // Turbopack reports route-matching failures as app-structure issues.
      // Webpack needs an HMR server error so dev can finish booting and surface
      // the problem to connected clients instead of throwing from this watcher.
      if (!opts.turbo) {
        if (numConflicting === 0 && routeMatchingError) {
          hotReloader.setHmrServerError(routeMatchingError)
        } else if (numConflicting === 0 && previousRouteMatchingErrors) {
          hotReloader.clearHmrServerError()
        }
      }
      previousRouteMatchingErrors = routeMatchingErrorsKey
      for (const pageAppPaths of Object.values(appPagePaths)) {
        pageAppPaths.sort(compareAppPaths)
      }

      normalizeCatchAllRoutes(appPaths)

      // Make sure to sort parallel routes to make the result deterministic.
      serverFields.appPathRoutes = Object.fromEntries(
        Object.entries(appPaths).map(([k, v]) => [k, v.sort(compareAppPaths)])
      )
      await propagateServerField(
        opts,
        'appPathRoutes',
        serverFields.appPathRoutes
      )

      // fsChecker replaces the removed dev matcher providers. Refresh its
      // definitions on every watcher pass so newly added routes can be ensured
      // and rendered without waiting for a separate matcher reload.
      const pageRouteDefinitions = [
        ...pageRoutes.map(
          ({ route, filePath }) =>
            ({
              kind: RouteKind.PAGES,
              pathname: route,
              page: route,
              bundlePath: path.posix.join('pages', normalizePagePath(route)),
              filename: filePath,
              ...(opts.nextConfig.i18n ? { i18n: {} } : undefined),
            }) satisfies LocaleRouteDefinition<RouteKind.PAGES>
        ),
        ...pageApiRoutes.map(
          ({ route, filePath }) =>
            ({
              kind: RouteKind.PAGES_API,
              pathname: route,
              page: route,
              bundlePath: path.posix.join('pages', normalizePagePath(route)),
              filename: filePath,
              ...(opts.nextConfig.i18n ? { i18n: {} } : undefined),
            }) satisfies LocaleRouteDefinition<RouteKind.PAGES_API>
        ),
      ] satisfies Array<
        LocaleRouteDefinition<RouteKind.PAGES | RouteKind.PAGES_API>
      >

      const appRouteDefinitions = [
        ...Object.entries(appPagePaths).map(([route, routeAppPaths]) => {
          const page = selectAppPageEntry(route, routeAppPaths)
          const filePath = appRouteFilePaths.get(page)!
          return {
            kind: RouteKind.APP_PAGE,
            pathname: route,
            page,
            bundlePath: path.posix.join('app', normalizePagePath(page)),
            filename: filePath,
            appPaths: routeAppPaths,
          } satisfies AppPageRouteDefinition
        }),
        ...appRouteHandlers.map(({ route, page, filePath }) => {
          return {
            kind: filePath.endsWith('.go')
              ? RouteKind.APP_ROUTE_GO
              : RouteKind.APP_ROUTE,
            pathname: route,
            page,
            bundlePath: path.posix.join('app', normalizePagePath(page)),
            filename: filePath,
          } satisfies AppRouteRouteDefinition | AppGoRouteRouteDefinition
        }),
      ] satisfies Array<
        | AppPageRouteDefinition
        | AppRouteRouteDefinition
        | AppGoRouteRouteDefinition
      >

      opts.fsChecker.setRouteDefinitions('pageFile', pageRouteDefinitions)
      opts.fsChecker.setRouteDefinitions('appFile', appRouteDefinitions)

      const routeKinds = new Map(
        [...pageRouteDefinitions, ...appRouteDefinitions].map((definition) => [
          definition.pathname,
          definition.kind,
        ])
      )

      // The scan can await while Turbopack updates proxy.go's matchers. Preserve
      // the latest failure or recovery state instead of committing its snapshot.
      if (
        middlewareEntry?.runtime === 'go' &&
        serverFields.middleware?.runtime === 'go'
      ) {
        middlewareEntry.matchers = serverFields.middleware.matchers
      }
      // TODO: pass this to fsChecker/next-dev-server?
      serverFields.middleware = middlewareEntry
      // A removed or replaced proxy.go takes its Config error with it.
      if (middlewareEntry?.runtime !== 'go') {
        serverFields.goProxyConfigError = undefined
      }

      await propagateServerField(opts, 'middleware', serverFields.middleware)
      serverFields.hasAppNotFound = hasRootAppNotFound

      const getMatcher =
        serverFields.middleware?.runtime === 'go'
          ? getGoProxyMatcher
          : getMiddlewareRouteMatcher
      opts.fsChecker.middlewareMatcher = serverFields.middleware?.matchers
        ? getMatcher(serverFields.middleware.matchers)
        : undefined

      const interceptionRoutes = generateInterceptionRoutesRewrites(
        Object.keys(appPaths),
        opts.nextConfig.basePath
      ).map((item) =>
        buildCustomRoute(
          'before_files_rewrite',
          item,
          opts.nextConfig.basePath,
          opts.nextConfig.experimental.caseSensitiveRoutes
        )
      )

      // This runs on every watcher pass (i.e. every file change). Drop the
      // interception rewrites from the previous pass before adding the new
      // ones: a duplicated dynamic interception rewrite matches its own output
      // (e.g. `/list/:id` matches `/list/(.)1`), so every stale copy would add
      // another `(.)` marker to the rewritten path and the intercepted params.
      // Mutate in place to keep the user-defined `beforeFiles` rewrites first.
      const { beforeFiles } = opts.fsChecker.rewrites
      if (previousInterceptionRoutes.size > 0) {
        let writeIndex = 0
        for (const route of beforeFiles) {
          if (!previousInterceptionRoutes.has(route)) {
            beforeFiles[writeIndex++] = route
          }
        }
        beforeFiles.length = writeIndex
      }
      beforeFiles.push(...interceptionRoutes)
      previousInterceptionRoutes = new Set(interceptionRoutes)

      const exportPathMap =
        (typeof nextConfig.exportPathMap === 'function' &&
          (await nextConfig.exportPathMap?.(
            {},
            {
              dev: true,
              dir: opts.dir,
              outDir: null,
              distDir: distDir,
              buildId: 'development',
            }
          ))) ||
        {}

      const exportPathMapEntries = Object.entries(exportPathMap || {})

      if (exportPathMapEntries.length > 0) {
        opts.fsChecker.exportPathMapRoutes = exportPathMapEntries.map(
          ([key, value]) =>
            buildCustomRoute(
              'before_files_rewrite',
              {
                source: key,
                destination: `${value.page}${
                  value.query ? '?' : ''
                }${qs.stringify(value.query)}`,
              },
              opts.nextConfig.basePath,
              opts.nextConfig.experimental.caseSensitiveRoutes
            )
        )
      }

      try {
        // we serve a separate manifest with all pages for the client in
        // dev mode so that we can match a page after a rewrite on the client
        // before it has been built and is populated in the _buildManifest
        const sortedRoutes = getSortedRoutes(
          // Turbopack reports routes nested inside a catch-all segment as an
          // error and doesn't create entrypoints for them. Leave them out here
          // so they don't stop the dev server from starting.
          opts.turbo
            ? routedPages.filter((page) => !isNestedInCatchAllSegment(page))
            : routedPages
        )

        opts.fsChecker.dynamicRoutes = sortedRoutes.map(
          (page): FilesystemDynamicRoute => {
            const regex = getNamedRouteRegex(page, {
              prefixRouteKeys: true,
              includePrefix: true,
              includeSuffix: true,
            })
            return {
              regex: regex.re.toString(),
              namedRegex: regex.namedRegex,
              routeKeys: regex.routeKeys,
              match: getRouteMatcher(regex),
              page,
              kind:
                routeKinds.get(page) ??
                (isAPIRoute(page) ? RouteKind.PAGES_API : RouteKind.PAGES),
            }
          }
        )

        const dataRoutes: typeof opts.fsChecker.dynamicRoutes = []

        for (const page of sortedRoutes) {
          const route = buildDataRoute(page, 'development')
          const routeRegex = getNamedRouteRegex(route.page, {
            prefixRouteKeys: true,
          })
          dataRoutes.push({
            ...route,
            regex: routeRegex.re.toString(),
            namedRegex: routeRegex.namedRegex,
            routeKeys: routeRegex.routeKeys,
            match: getRouteMatcher({
              // TODO: fix this in the manifest itself, must also be fixed in
              // upstream builder that relies on this
              re: opts.nextConfig.i18n
                ? new RegExp(
                    addLocalePrefixToDataRouteRegex(
                      route.dataRouteRegex,
                      'development'
                    )
                  )
                : new RegExp(route.dataRouteRegex),
              groups: routeRegex.groups,
            }),
            kind: isAPIRoute(route.page)
              ? RouteKind.PAGES_API
              : RouteKind.PAGES,
          })
        }
        opts.fsChecker.dynamicRoutes.unshift(...dataRoutes)

        // For Turbopack ADDED_PAGE and REMOVED_PAGE are implemented in hot-reloader-turbopack.ts
        // in order to avoid a race condition where ADDED_PAGE and REMOVED_PAGE are sent before Turbopack picked up the file change.
        if (!opts.turbo) {
          const sortedRoutesChanged =
            prevSortedRoutes.length !== sortedRoutes.length ||
            prevSortedRoutes.some((route, idx) => route !== sortedRoutes[idx])

          // The first aggregation has nothing to compare against, so every
          // route would look added to a client that is already connected.
          if (hasComputedSortedRoutes && sortedRoutesChanged) {
            const addedRoutes = sortedRoutes.filter(
              (route) => !prevSortedRoutes.includes(route)
            )
            const removedRoutes = prevSortedRoutes.filter(
              (route) => !sortedRoutes.includes(route)
            )

            // emit the change so clients fetch the update
            hotReloader.send({
              type: HMR_MESSAGE_SENT_TO_BROWSER.DEV_PAGES_MANIFEST_UPDATE,
              data: [
                {
                  devPagesManifest: true,
                },
              ],
            })

            addedRoutes.forEach((route) => {
              hotReloader.send({
                type: HMR_MESSAGE_SENT_TO_BROWSER.ADDED_PAGE,
                data: [route],
              })
            })

            removedRoutes.forEach((route) => {
              hotReloader.send({
                type: HMR_MESSAGE_SENT_TO_BROWSER.REMOVED_PAGE,
                data: [route],
              })
            })
          }
        }
        prevSortedRoutes = sortedRoutes
        hasComputedSortedRoutes = true

        if (enabledTypeScript) {
          // Using === false to make the check clearer.
          if (typescriptStatusFromLastAggregation === false) {
            // we tolerate the error here as this is best effort
            // and the manual install command will be shown
            await verifyTypeScript(opts)
              .then(() => {
                tsconfigChange = true
              })
              .catch(() => {})
          }

          if (writeEnvDefinitions && nextConfig.experimental?.typedEnv) {
            // TODO: The call to propagateServerField 'loadEnvConfig' causes the env to be loaded twice on env file changes.
            const loadEnvConfig = (
              require('@next/env') as typeof import('@next/env')
            ).loadEnvConfig
            const { loadedEnvFiles } = loadEnvConfig(
              dir,
              process.env.NODE_ENV === 'development',
              // Silent as it's the second time `loadEnvConfig` is called in this pass.
              undefined,
              true
            )

            const createEnvDefinitions = (
              require('../experimental/create-env-definitions') as typeof import('../experimental/create-env-definitions')
            ).createEnvDefinitions
            await createEnvDefinitions({
              distDir,
              loadedEnvFiles: [
                ...loadedEnvFiles,
                {
                  path: nextConfig.configFileName,
                  env: nextConfig.env,
                  contents: '',
                },
              ],
            })
          }

          const routeTypesManifest = await createRouteTypesManifest({
            dir,
            pageRoutes,
            appRoutes,
            layoutRoutes,
            slots,
            redirects: opts.nextConfig.redirects,
            rewrites: opts.nextConfig.rewrites,
            // Ensure relative paths in validator.ts are computed from validatorFilePath,
            // matching behavior of build and CLI typegen.
            validatorFilePath,
            appRouteHandlers,
            pageApiRoutes,
          })

          await writeRouteTypesManifest(
            routeTypesManifest,
            routeTypesFilePath,
            opts.nextConfig
          )
          await writeValidatorFile(
            routeTypesManifest,
            validatorFilePath,
            Boolean(nextConfig.experimental.strictRouteTypes)
          )

          // Generate cache-life types if cacheLife config exists
          const cacheLifeFilePath = path.join(distTypesDir, 'cache-life.d.ts')
          writeCacheLifeTypes(opts.nextConfig.cacheLife, cacheLifeFilePath)

          await writeRootParamsTypes(
            routeTypesManifest,
            path.join(distTypesDir, 'root-params.d.ts')
          )
        }

        lastPassFiles = watchedFiles

        if (!resolved) {
          resolve()
          resolved = true
        }
      } catch (e) {
        if (!resolved) {
          reject(e)
          resolved = true
        } else {
          Log.warn('Failed to reload dynamic routes:', e)
        }
      }
    }

    const handleAggregation = async () => {
      const knownFiles: KnownFiles = wp.getTimeInfoEntries()

      if (!hadWatchpackInitialScan) {
        // Watchpack can emit an aggregation while its initial directory scan
        // is still in flight. Ignore partial passes so they can't publish a
        // reduced set of routes. Bounded by a deadline so an unwatchable file
        // can never hold back route updates.
        if (
          performance.now() + performance.timeOrigin < initialScanDeadline &&
          initialPageFiles.some(
            (file) => fs.existsSync(file) && !knownFiles.has(file)
          )
        ) {
          return
        }
        hadWatchpackInitialScan = true
        const isUnchangedSinceSnapshot = matchesSnapshot(knownFiles)
        // Only needed for this comparison.
        snapshotInputs = undefined

        // Nothing changed since the snapshot pass: its results stand, so only
        // record the watch times that later aggregations compare against.
        if (isUnchangedSinceSnapshot) {
          recordWatchTimes(knownFiles)
          lastPassFiles = getWatchedFiles(knownFiles)
          return
        }
      } else if (canReuseLastPass(knownFiles, getWatchedFiles(knownFiles))) {
        recordWatchTimes(knownFiles)
        return
      }

      await processRouteFiles(knownFiles, false)
    }
    // Watchpack doesn't await its listeners, and a scan awaits between reading
    // the file snapshot and publishing the route state. Run one scan at a time
    // and coalesce the events that arrive meanwhile into one trailing scan, so
    // an older scan can't interleave with, or publish after, a newer one. The
    // startup passes below run before any aggregation is scheduled.
    const scheduleAggregation = serializeAndCoalesce(handleAggregation)
    const onWatchpackAggregated = () => {
      // Route additions and removals may not invalidate a compiled entry.
      // Watchpack's initial scan only reports the files present at startup.
      if (hadWatchpackInitialScan) clearServerRuntimeErrors()
      scheduleAggregation()
    }

    try {
      // Watchpack may already have finished its initial scan while the hot
      // reloader was created. Then its results are used as they are.
      if (hasPendingAggregation && !watcherReleaseFile) {
        hasPendingAggregation = false
        await handleAggregation()
      }
      if (!hadInitialScan && initialFiles.length > 0) {
        // Otherwise serve requests as soon as the snapshot is processed,
        // instead of waiting for Watchpack's initial scan.
        snapshotInputs = new Set(
          initialFiles
            .filter(isRouteDiscoveryInput)
            .concat(files.filter((file) => fs.existsSync(file)))
        )
        await processRouteFiles(
          new Map(Array.from(snapshotInputs, (file) => [file, undefined])),
          true
        )
      }
    } finally {
      const startHandlingAggregations = () => {
        onAggregated = onWatchpackAggregated
        // Aggregations reported while the passes above were running.
        if (hasPendingAggregation) {
          hasPendingAggregation = false
          onWatchpackAggregated()
        }
      }
      if (watcherReleaseFile) {
        const releaseTimer = setInterval(() => {
          if (fs.existsSync(watcherReleaseFile)) {
            clearInterval(releaseTimer)
            startHandlingAggregations()
          }
        }, 50)
        releaseTimer.unref()
      } else {
        startHandlingAggregations()
      }
    }
  })

  const clientPagesManifestPath = `/_next/${CLIENT_STATIC_FILES_PATH}/development/${DEV_CLIENT_PAGES_MANIFEST}`
  opts.fsChecker.devVirtualFsItems.add(clientPagesManifestPath)

  const devMiddlewareManifestPath = `/_next/${CLIENT_STATIC_FILES_PATH}/development/${DEV_CLIENT_MIDDLEWARE_MANIFEST}`
  opts.fsChecker.devVirtualFsItems.add(devMiddlewareManifestPath)

  const devTurbopackMiddlewareManifestPath = `/_next/${CLIENT_STATIC_FILES_PATH}/development/${TURBOPACK_CLIENT_MIDDLEWARE_MANIFEST}`
  opts.fsChecker.devVirtualFsItems.add(devTurbopackMiddlewareManifestPath)

  async function requestHandler(req: IncomingMessage, res: ServerResponse) {
    const parsedUrl = parseUrl(req.url || '/')
    const pathname = parsedUrl !== undefined ? parsedUrl.pathname : null

    if (pathname !== null && pathname.includes(clientPagesManifestPath)) {
      res.statusCode = 200
      res.setHeader('Content-Type', JSON_CONTENT_TYPE_HEADER)
      res.end(
        JSON.stringify({
          pages: prevSortedRoutes.filter(
            (route) => !opts.fsChecker.appFiles.has(route)
          ),
        })
      )
      return { finished: true }
    }

    if (
      pathname !== null &&
      (pathname.includes(devMiddlewareManifestPath) ||
        pathname.includes(devTurbopackMiddlewareManifestPath))
    ) {
      res.statusCode = 200
      res.setHeader('Content-Type', JSON_CONTENT_TYPE_HEADER)
      res.end(JSON.stringify(serverFields.middleware?.matchers || []))
      return { finished: true }
    }
    return { finished: false }
  }

  function logErrorWithOriginalStack(
    err: unknown,
    type?: 'unhandledRejection' | 'uncaughtException' | 'warning' | 'app-dir',
    route?: string
  ) {
    if (err instanceof Error) {
      err.message = deobfuscateText(err.message)
    }
    if (
      type !== 'warning' &&
      !(err instanceof ModuleBuildError) &&
      !(err instanceof TurbopackInternalError)
    ) {
      // Expose server errors to the MCP `get_errors` tool, so they are
      // available even when no browser is connected. Compilation errors are
      // reported separately as build errors.
      recordServerRuntimeError(
        err,
        route ?? workAsyncStorage.getStore()?.route ?? null
      )
    }
    if (err instanceof ModuleBuildError) {
      // Errors that may come from issues from the user's code
      Log.error(err.message)
    } else if (err instanceof TurbopackInternalError) {
      // An internal Turbopack error that has been handled by next-swc, written
      // to disk and a simplified message shown to user on the Rust side.
    } else if (type === 'warning') {
      Log.warn(err)
    } else if (type === 'app-dir') {
      Log.error(err)
    } else if (type) {
      Log.error(`${type}:`, err)
    } else {
      Log.error(err)
    }
  }

  return {
    serverFields,
    hotReloader,
    requestHandler,
    logErrorWithOriginalStack,

    async ensureMiddleware(requestUrl?: string) {
      if (!serverFields.actualMiddlewareFile) return
      // An invalid proxy.go Config fails the request, like a proxy that does
      // not compile, rather than skipping the proxy and serving routes it may
      // protect. `next build` fails on the same Config.
      if (
        serverFields.middleware?.runtime === 'go' &&
        serverFields.goProxyConfigError
      ) {
        throw new ModuleBuildError(serverFields.goProxyConfigError)
      }
      return hotReloader.ensurePage({
        page: serverFields.actualMiddlewareFile,
        clientOnly: false,
        definition: undefined,
        url: requestUrl,
      })
    },
  }
}

export async function setupDevBundler(opts: SetupOpts) {
  const isSrcDir = path
    .relative(opts.dir, opts.pagesDir || opts.appDir || '')
    .startsWith('src')
  await installBindings(opts.nextConfig.experimental?.useWasmBinary)

  // Set up code frame renderer for error formatting
  const { installCodeFrameSupport } =
    require('../install-code-frame') as typeof import('../install-code-frame')
  installCodeFrameSupport()

  const result = await startWatcher({
    ...opts,
    isSrcDir,
  })

  opts.telemetry.record(
    eventCliSession(opts.nextConfig, {
      webpackVersion: 5,
      isSrcDir,
      turboFlag: !!opts.turbo,
      cliCommand: 'dev',
      appDir: !!opts.appDir,
      pagesDir: !!opts.pagesDir,
      isCustomServer: !!opts.isCustomServer,
      hasNowJson: !!(await findUp('now.json', { cwd: opts.dir })),
    })
  )

  // Track build features for dev server here:
  opts.telemetry.record([
    {
      eventName: EVENT_BUILD_FEATURE_USAGE,
      payload: {
        featureName: 'turbopackFileSystemCache',
        invocationCount: isFileSystemCacheEnabledForDev(opts.nextConfig)
          ? 1
          : 0,
      },
    },
    {
      eventName: EVENT_BUILD_FEATURE_USAGE,
      payload: {
        featureName: 'experimental/goRoutes',
        invocationCount: opts.nextConfig.experimental.goRoutes ? 1 : 0,
      },
    },
  ])

  return result
}

export type DevBundler = Awaited<ReturnType<typeof setupDevBundler>>

// Returns a trace rewritten through Turbopack's sourcemaps
