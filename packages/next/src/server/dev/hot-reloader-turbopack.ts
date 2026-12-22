import type { Socket } from 'net'
import { mkdir } from 'fs/promises'
import { realpathSync } from 'fs'
import * as inspector from 'inspector'
import { join, relative, sep, basename } from 'path'

import ws from 'next/dist/compiled/ws'

import type { OutputState } from '../../build/output/store'
import type { ActionManifest } from '../../build/webpack/plugins/flight-client-entry-plugin'
import { store as consoleStore } from '../../build/output/store'
import type {
  CompilationError,
  HmrMessageSentToBrowser,
  RuntimeErrorStateMessage,
  NextJsHotReloaderInterface,
  ReloadPageMessage,
  SyncMessage,
  TurbopackConnectedMessage,
} from './hot-reloader-types'
import {
  HMR_MESSAGE_SENT_TO_BROWSER,
  HMR_MESSAGE_SENT_TO_SERVER,
} from './hot-reloader-types'
import { recursiveDeleteSyncWithAsyncRetries } from '../../lib/recursive-delete'
import { ensureGoSdkQueued, goSdkOptions } from '../../lib/go-sdk'
import type {
  Update as TurbopackUpdate,
  Endpoint,
  WrittenEndpoint,
  TurbopackResult,
  Project,
  Entrypoints,
  Issue,
  NodeJsPartialHmrUpdate,
} from '../../build/swc/types'
import { createDefineEnv, getBindingsSync } from '../../build/swc'
import * as Log from '../../build/output/log'
import { readGoProxyConfig } from '../../build/analysis/go-config'
import type { ProxyMatcher } from '../../build/analysis/get-page-static-info'
import { getGoProxyMatcher } from '../lib/native-proxy-matcher'
import {
  BLOCKED_PAGES,
  CLIENT_REFERENCE_MANIFEST,
  SERVER_REFERENCE_MANIFEST,
} from '../../shared/lib/constants'
import {
  getOverlayMiddleware,
  getSourceMapMiddleware,
  getOriginalStackFrames,
} from './middleware-turbopack'
import { PageNotFoundError } from '../../shared/lib/utils'
import { debounce } from '../utils'
import { clearManifestCache, loadManifest } from '../load-manifest.external'
import { loadClientReferenceManifestForPage } from '../load-components'
import { setManifestsSingleton } from '../app-render/manifests-singleton'
import { deleteCache } from './require-cache'
import {
  dropDevValidationWorker,
  mirrorModuleStateToDevValidationWorker,
} from './dev-validation-worker-pool'
import {
  clearAllModuleContexts,
  clearModuleContext,
} from '../lib/render-server'
import { denormalizePagePath } from '../../shared/lib/page-path/denormalize-page-path'
import { trace, type Span } from '../../trace'
import { formatCompileTrigger } from '../../shared/lib/format-compile-trigger'
import {
  AssetMapper,
  type ChangeSubscriptions,
  type ClientState,
  handleEntrypoints,
  handlePagesErrorRoute,
  handleRouteType,
  hasEntrypointForKey,
  msToNs,
  type ReadyIds,
  type SendHmr,
  type StartBuilding,
  processTopLevelIssues,
  printNonFatalIssue,
  type StartChangeSubscription,
} from './turbopack-utils'
import {
  propagateServerField,
  type ServerFields,
  type SetupOpts,
} from '../lib/router-utils/setup-dev-bundler'
import { TurbopackManifestLoader } from '../../shared/lib/turbopack/manifest-loader'
import type { RouteIdentity } from '../route-definitions/route-definition'
import type { TurbopackRoutePublisher } from '../lib/router-utils/turbopack-dev-routes'
import {
  hasTurbopackPage,
  isAppRouteKind,
  lookupTurbopackRoute,
  lookupTurbopackRouteByPathname,
} from '../lib/router-utils/dev-route-snapshot'
import { getMiddlewareRouteMatcher } from '../../shared/lib/router/utils/middleware-route-matcher'
import {
  type EntryKey,
  getEntryKey,
  splitEntryKey,
} from '../../shared/lib/turbopack/entry-key'
import {
  createBinaryHmrMessageData,
  FAST_REFRESH_RUNTIME_RELOAD,
} from './messages'
import { generateEncryptionKeyBase64 } from '../app-render/encryption-utils-server'
import { isAppPageRouteDefinition } from '../route-definitions/app-page-route-definition'
import { normalizeAppPath } from '../../shared/lib/router/utils/app-paths'
import type { ModernSourceMapPayload } from '../lib/source-maps'
import { isDeferredEntry } from '../../build/entries'
import { setBundlerFindSourceMapImplementation } from '../patch-error-inspect'
import { setBundlerFindSourceMapURLImplementation } from '../lib/source-maps'
import { getSourceMapURLFromTurbopack } from './turbopack-source-map-url'
import {
  formatIssue,
  getIssueKey,
  isFileSystemCacheEnabledForDev,
  isWellKnownError,
  ModuleBuildError,
  processIssues,
  renderStyledStringToErrorAnsi,
  type EntryIssuesMap,
  type IssuesMap,
  type TopLevelIssuesMap,
} from '../../shared/lib/turbopack/utils'
import { getDevOverlayFontMiddleware } from '../../next-devtools/server/font/get-dev-overlay-font-middleware'
import { devIndicatorServerState } from './dev-indicator-server-state'
import { getDisableDevIndicatorMiddleware } from '../../next-devtools/server/dev-indicator-middleware'
import { getRestartDevServerMiddleware } from '../../next-devtools/server/restart-dev-server-middleware'
import { backgroundLogCompilationEvents } from '../../shared/lib/turbopack/compilation-events'
import { DeferredEmit } from '../../shared/lib/turbopack/deferred-emit'
import { getSupportedBrowsers } from '../../build/get-supported-browsers'
import {
  isPagesFileIssue,
  isStrictRouteMatchingIssue,
  printBuildErrors,
} from '../../build/print-build-errors'
import { getStrictRouteMatchingDefaultWarning } from '../lib/router-utils/strict-route-matching-config'
import { receiveBrowserLogsTurbopack } from './browser-logs/receive-logs'
import { getTurbopackProjectPath } from '../../lib/turbopack-root'
import { seedTurbopackCacheIfNeeded } from '../../lib/turbopack-cache-seed'
import {
  devToolsConfigMiddleware,
  getDevToolsConfig,
} from '../../next-devtools/server/devtools-config-middleware'
import { getAttachNodejsDebuggerMiddleware } from '../../next-devtools/server/attach-nodejs-debugger-middleware'
import {
  connectReactDebugChannel,
  connectReactDebugChannelForHtmlRequest,
  deleteReactDebugChannelForHtmlRequest,
  setReactDebugChannelForHtmlRequest,
} from './debug-channel'
import {
  getPendingVersionInfo,
  getVersionInfo,
  matchNextPageBundleRequest,
} from './hot-reloader-shared-utils'
import type { VersionInfo } from './parse-version-info'
import { getMcpMiddleware } from '../mcp/get-mcp-middleware'
import { formatCompilationIssues } from '../mcp/tools/utils/format-compilation-issues'
import {
  getRequestInsightsSnapshot,
  isRequestInsightsEnabled,
} from '../lib/trace/request-insights'
import { resolvePathToRoute } from '../mcp/tools/utils/resolve-path-to-route'
import { handleErrorStateResponse } from '../mcp/tools/get-errors'
import { clearServerRuntimeErrors } from '../mcp/tools/next-instance-error-state'
import { handlePageMetadataResponse } from '../mcp/tools/get-page-metadata'
import { setStackFrameResolver } from '../mcp/tools/utils/format-errors'
import { createRuntimeErrorStateHandler } from './runtime-error-state'
import { recordMcpTelemetry } from '../mcp/mcp-telemetry-tracker'
import { getFileLogger } from './browser-logs/file-logger'
import type { ServerCacheStatus } from '../../next-devtools/dev-overlay/cache-indicator'
import type { Lockfile } from '../../build/lockfile'
import {
  sendSerializedErrorsToClient,
  sendSerializedErrorsToClientForHtmlRequest,
  setErrorsRscStreamForHtmlRequest,
} from './serialized-errors'

const wsServer = new ws.Server({ noServer: true })
const isTestMode = !!(
  process.env.NEXT_TEST_MODE ||
  process.env.__NEXT_TEST_MODE ||
  process.env.DEBUG
)

const sessionId = Math.floor(Number.MAX_SAFE_INTEGER * Math.random())

/** Output directory (relative to `distDir`) of server-HMR-managed chunks. */
const SERVER_HMR_CHUNKS_DIR = join('server', 'chunks')

/** The file name of a Turbopack Node.js runtime chunk. */
const TURBOPACK_RUNTIME_FILE = '[turbopack]_runtime.js'

// How long a server component change observed outside of an update waits for
// that update's start before it is announced on its own.
const SERVER_COMPONENT_CHANGES_FALLBACK_MS = 100

const TURBOPACK_OUTPUT_DIRS = [
  join('static', 'chunks'),
  join('static', 'media'),
  join('static', 'service-worker'),
  join('server', 'app'),
  join('server', 'pages'),
  SERVER_HMR_CHUNKS_DIR,
  join('server', 'assets'),
  join('server', 'edge', 'chunks'),
  join('server', 'edge', 'assets'),
  join('server', 'middleware'),
  join('server', 'instrumentation'),
]

const RETAINED_OUTPUT_PATHS = new Set([
  'cache',
  'lock',
  ...TURBOPACK_OUTPUT_DIRS,
])

declare const __next__clear_chunk_cache__: (() => void) | null | undefined

declare const __turbopack_server_hmr_apply__:
  | ((update: NodeJsPartialHmrUpdate) => void)
  | undefined

declare global {
  /**
   * Sync with  `turbopack/crates/turbopack-ecmascript-runtime/js/src/nodejs/runtime/nodejs-globals.d.ts`.
   */
  var __turbopack_server_hmr_handlers__: Map<string, unknown> | undefined
  var __turbopack_ensure_chunk__:
    | ((chunkPath: string) => void | Promise<void>)
    | undefined
}

function setupServerHmr(
  project: Project,
  {
    reEvaluateAllModulesExpensive,
    onApplied,
  }: {
    reEvaluateAllModulesExpensive: () => void | Promise<void>
    onApplied: (chunkPaths: string[]) => void | Promise<void>
  }
) {
  let pending = Promise.resolve()
  // What the server runtimes have loaded lives in Turbopack, which diffs each
  // requested route against it.
  let needsReEvaluation = false

  // Test-only: makes the first partial update pulled for a route whose entry
  // paths include this value take the re-evaluation fallback below instead of
  // being applied, so tests can exercise the fallback deterministically.
  let forceReEvaluationForEntryPath: string | undefined =
    process.env.NEXT_TEST_SERVER_HMR_FORCE_REEVALUATION || undefined

  async function recover(entryPaths: string[]) {
    try {
      await reEvaluateAllModulesExpensive()
      // The requested route loads from scratch next.
      await project.resetServerHmrState(entryPaths)
      needsReEvaluation = false
    } catch (error) {
      console.error('[Server HMR] Re-evaluating modules failed:', error)
    }
  }

  function apply(entryPaths: string[]): Promise<void> {
    const applyPromise = pending.then(async () => {
      if (needsReEvaluation) {
        await recover(entryPaths)
        return
      }

      try {
        // `issues` is intentionally dropped: this pull scans project-wide chunk
        // lists, so its issues may belong to an unrelated or removed route, and
        // endpoint writes already report route-scoped issues.
        const { value: update } = await project.getServerHmrUpdate(entryPaths)
        switch (update.kind) {
          case 'none':
            return
          case 'partial': {
            if (
              forceReEvaluationForEntryPath !== undefined &&
              entryPaths.includes(forceReEvaluationForEntryPath)
            ) {
              forceReEvaluationForEntryPath = undefined
              console.log('[Server HMR] Test hook: forcing full re-evaluation')
              break
            }

            const handlers = globalThis.__turbopack_server_hmr_handlers__
            if (!handlers || handlers.size === 0) return

            if (typeof __turbopack_server_hmr_apply__ === 'function') {
              try {
                // Each update targets one runtime directory, so it is routed
                // only to its own runtime.
                for (const instruction of update.updates) {
                  const payload: NodeJsPartialHmrUpdate = {
                    type: 'partial',
                    instruction,
                  }
                  __turbopack_server_hmr_apply__(payload)
                  mirrorModuleStateToDevValidationWorker({
                    type: 'apply',
                    update: payload,
                  })
                }

                const updatedChunkPaths = update.updates.flatMap(
                  (instruction) => Object.keys(instruction.chunks ?? {})
                )
                if (updatedChunkPaths.length > 0) {
                  await onApplied(updatedChunkPaths)
                }
                return
              } catch {}
            }
            break
          }
          case 'restart':
            break
          default:
            throw new Error(
              `Unknown server HMR update kind: ${(update as { kind: string }).kind}`
            )
        }
      } catch (error) {
        console.error(
          '[Server HMR] Update failed, re-evaluating modules:',
          error
        )
      }

      needsReEvaluation = true
      await recover(entryPaths)
    })
    pending = applyPromise
    return applyPromise
  }

  /** Re-evaluates all modules on the next pull. */
  function invalidate() {
    pending = pending.then(() => {
      needsReEvaluation = true
    })
  }

  function reset(): Promise<void> {
    const resetState = async () => {
      needsReEvaluation = false
      try {
        await project.resetServerHmrState()
      } catch (error) {
        // Keep the queue usable; the next pull re-evaluates everything instead.
        needsReEvaluation = true
        console.error('[Server HMR] Clearing the loaded state failed:', error)
      }
    }
    const resetPromise = pending.then(resetState, resetState)
    pending = resetPromise
    return resetPromise
  }

  return { apply, invalidate, reset }
}

function getSourceMapFromTurbopack(
  project: Project,
  sourceURL: string
): ModernSourceMapPayload | undefined {
  let sourceMapJson: string | null = null

  try {
    sourceMapJson = project.getSourceMapSync(sourceURL)
  } catch (err) {}

  if (sourceMapJson === null) {
    return undefined
  } else {
    return JSON.parse(sourceMapJson)
  }
}

/** How many times ensurePage restarts a compile for route updates. */
const MAX_ENSURE_PAGE_ATTEMPTS = 5

export async function createHotReloaderTurbopack(
  opts: SetupOpts & { isSrcDir: boolean },
  serverFields: ServerFields,
  distDir: string,
  resetFetch: () => void,
  lockfile: Lockfile,
  serverFastRefresh: boolean | undefined,
  routePublisher: TurbopackRoutePublisher
): Promise<NextJsHotReloaderInterface> {
  const dev = true
  const buildId = 'development'
  const { nextConfig, dir: projectPath } = opts
  const lazyDynamicImports = nextConfig.experimental.turbopackLazyDynamicImports
  const lazyDynamicImportsSSR =
    nextConfig.experimental.turbopackLazyDynamicImportsSSR

  const bindings = getBindingsSync()

  // Turbopack requires native bindings and cannot run with WASM bindings.
  // Detect this early and give a clear, actionable error message.
  if (bindings.isWasm) {
    throw new Error(
      `Turbopack is not supported on this platform (${process.platform}/${process.arch}) because native bindings are not available. ` +
        `Only WebAssembly (WASM) bindings were loaded, and Turbopack requires native bindings.\n\n` +
        `To use Next.js on this platform, use Webpack instead:\n` +
        `  next dev --webpack\n\n` +
        `For more information, see: https://nextjs.org/docs/app/api-reference/turbopack#supported-platforms`
    )
  }

  // This must finish before Turbopack records any writes. Once turbo-tasks has
  // recorded a write effect, it dedups by hash without checking the file.
  await recursiveDeleteSyncWithAsyncRetries(distDir, RETAINED_OUTPUT_PATHS)
  await Promise.all(
    TURBOPACK_OUTPUT_DIRS.map((subDir) =>
      recursiveDeleteSyncWithAsyncRetries(
        join(distDir, subDir),
        undefined,
        nextConfig.experimental.turbopackStaleOutputMaxAge
      )
    )
  )

  // For the debugging purpose, check if createNext or equivalent next instance setup in test cases
  // works correctly. Normally `run-test` hides output so only will be visible when `--debug` flag is used.
  if (isTestMode) {
    ;(require('console') as typeof import('console')).log(
      'Creating turbopack project',
      {
        dir: projectPath,
        testMode: isTestMode,
      }
    )
  }

  const hasRewrites =
    opts.fsChecker.rewrites.afterFiles.length > 0 ||
    opts.fsChecker.rewrites.beforeFiles.length > 0 ||
    opts.fsChecker.rewrites.fallback.length > 0

  const hotReloaderSpan = trace('hot-reloader', undefined, {
    version: process.env.__NEXT_VERSION as string,
  })
  // Ensure the hotReloaderSpan is flushed immediately as it's the parentSpan for all processing
  // of the current `next dev` invocation.
  hotReloaderSpan.stop()

  // Initialize log monitor for file logging
  // Enable logging by default in development mode
  const mcpServerEnabled = !!nextConfig.experimental.mcpServer
  const fileLogger = getFileLogger()
  fileLogger.initialize(distDir, mcpServerEnabled)

  const encryptionKey = await generateEncryptionKeyBase64({
    isBuild: false,
    distDir,
  })

  // TODO: Implement
  let clientRouterFilters: any
  if (nextConfig.experimental.clientRouterFilter) {
    // TODO this need to be set correctly for filesystem cache to work
  }

  const supportedBrowsers = getSupportedBrowsers(projectPath, dev)
  const currentNodeJsVersion = process.versions.node

  const rootPath =
    opts.nextConfig.turbopack?.root ||
    opts.nextConfig.outputFileTracingRoot ||
    projectPath

  // Validate the root before seeding or creating anything for the project.
  const turbopackProjectPath = getTurbopackProjectPath(rootPath, projectPath)

  if (nextConfig.experimental.turbopackSeedCacheFromWorktree) {
    seedTurbopackCacheIfNeeded({
      projectDir: projectPath,
      distDir,
    })
  }

  const projectResult = await bindings.turbo.createProject(
    {
      rootPath,
      projectPath: turbopackProjectPath,
      distDir,
      nextConfig: opts.nextConfig,
      watch: {
        enable: dev,
        pollIntervalMs: nextConfig.watchOptions?.pollIntervalMs,
      },
      dev,
      env: process.env as Record<string, string>,
      defineEnv: createDefineEnv({
        isTurbopack: true,
        clientRouterFilters,
        config: nextConfig,
        dev,
        distDir,
        projectPath,
        fetchCacheKeyPrefix: opts.nextConfig.experimental.fetchCacheKeyPrefix,
        hasRewrites,
        // TODO: Implement
        middlewareMatchers: undefined,
        rewrites: opts.fsChecker.rewrites,
      }),
      buildId,
      encryptionKey,
      previewProps: opts.fsChecker.previewProps,
      browserslistQuery: supportedBrowsers.join(', '),
      noMangling: false,
      writeRoutesHashesManifest: false,
      currentNodeJsVersion,
      isPersistentCachingEnabled: isFileSystemCacheEnabledForDev(
        opts.nextConfig
      ),
      nextVersion: process.env.__NEXT_VERSION as string,
      serverHmr: serverFastRefresh,
    },
    {
      turbopackMemoryEviction:
        opts.nextConfig.experimental.turbopackMemoryEvictionMode,
      gc: opts.nextConfig.experimental.turbopackGcOptions,
      isShortSession: false,
    }
  )
  for (const issue of projectResult.issues) {
    printNonFatalIssue(issue)
  }
  const project = projectResult.value
  backgroundLogCompilationEvents(project, {
    eventTypes: [
      'StartupCacheInvalidationEvent',
      'TimingEvent',
      'SlowFilesystemEvent',
      'FilesystemSettlingEvent',
      'TraceEvent',
      'ServerHmrEntryDiffEvent',
    ],
    parentSpan: hotReloaderSpan,
  })
  setBundlerFindSourceMapImplementation(
    getSourceMapFromTurbopack.bind(null, project)
  )

  let canonicalDistDir = distDir
  try {
    canonicalDistDir = realpathSync(distDir)
  } catch {}
  setBundlerFindSourceMapURLImplementation(
    getSourceMapURLFromTurbopack.bind(null, canonicalDistDir)
  )

  // Set up code frame renderer using native bindings
  const { installCodeFrameSupport } =
    require('../lib/install-code-frame') as typeof import('../lib/install-code-frame')
  installCodeFrameSupport()

  let compileSpan: Span | undefined
  function stopCompileSpan() {
    const span = compileSpan
    compileSpan = undefined
    span?.stop()
  }

  const building = new Set<object>()
  let isShuttingDown = false
  opts.onDevServerCleanup?.(async () => {
    isShuttingDown = true
    building.clear()
    stopCompileSpan()
    setBundlerFindSourceMapImplementation(() => undefined)
    setBundlerFindSourceMapURLImplementation(() => null)
    if (process.env.__NEXT_DEV_WAIT_FOR_TURBOPACK_SHUTDOWN === '1') {
      await project.shutdown()
    } else {
      await project.onExit()
    }
    await lockfile.unlock()
  })
  // Subscription detects route additions/removals; returned endpoints stay lazy.
  const entrypointsSubscription = project.entrypointsSubscribe()

  const currentWrittenEntrypoints: Map<EntryKey, WrittenEndpoint> = new Map()
  const currentEntrypoints: Entrypoints = {
    global: {
      app: undefined,
      document: undefined,
      error: undefined,

      middleware: undefined,
      instrumentation: undefined,
    },

    page: new Map(),
    app: new Map(),
  }

  let routeSnapshot: ReturnType<TurbopackRoutePublisher['install']> | undefined
  let routeGeneration = 0
  let closed = false

  const currentTopLevelIssues: TopLevelIssuesMap = new Map()
  const currentEntryIssues: EntryIssuesMap = new Map()
  let previousRouteStructureIssues = ''

  function getAllCompilationErrors(logWarnings: boolean): Error[] {
    const errors: Error[] = []
    for (const issue of currentTopLevelIssues.values()) {
      if (issue.severity !== 'warning') {
        errors.push(new Error(formatIssue(issue)))
      }
    }
    for (const entryIssues of currentEntryIssues.values()) {
      for (const issue of entryIssues.values()) {
        if (issue.severity !== 'warning') {
          errors.push(new Error(formatIssue(issue)))
        } else if (logWarnings) {
          printNonFatalIssue(issue)
        }
      }
    }
    return errors
  }

  const manifestLoader = new TurbopackManifestLoader({
    buildId,
    distDir,
    encryptionKey,
    dev: true,
    sriEnabled: false,
  })

  // Dev specific
  const changeSubscriptions: ChangeSubscriptions = new Map()
  type ChangeListener = {
    endpoint: Endpoint
    server: boolean
    onChange: (change: TurbopackResult<void>) => Promise<void> | void
  }
  // What the entries' change subscriptions do on a change, which also applies to changes behind
  // their activated lazy imports.
  const changeListeners = new Map<EntryKey, ChangeListener>()
  // The lazily compiled dynamic imports that have been activated, by the entry that imports them.
  const activatedLazyKeys = new Map<EntryKey, Set<string>>()
  const lazyChangeSubscriptions = new Map<
    string,
    {
      listener: ChangeListener
      changed: Promise<AsyncIterableIterator<TurbopackResult<void>>>
    }
  >()
  const serverPathState = new Map<string, string>()
  const readyIds: ReadyIds = new Set()
  let currentEntriesHandlingResolve: ((value?: unknown) => void) | undefined
  let currentEntriesHandling = new Promise(
    (resolve) => (currentEntriesHandlingResolve = resolve)
  )

  const assetMapper = new AssetMapper()
  const serverAssetMapper = new AssetMapper()

  // Deferred entries state management
  const deferredEntriesConfig = nextConfig.experimental.deferredEntries
  const hasDeferredEntriesConfig =
    deferredEntriesConfig && deferredEntriesConfig.length > 0
  let onBeforeDeferredEntriesCalled = false
  let onBeforeDeferredEntriesPromise: Promise<void> | null = null
  // Track non-deferred entries that are currently being built
  const nonDeferredBuildingEntries: Set<string> = new Set()

  // Function to wait for all non-deferred entries to be built
  async function waitForNonDeferredEntries(): Promise<void> {
    return new Promise<void>((resolve) => {
      const checkEntries = () => {
        // Check if there are any non-deferred entries that are still building
        if (nonDeferredBuildingEntries.size === 0) {
          resolve()
        } else {
          // Check again after a short delay
          setTimeout(checkEntries, 100)
        }
      }
      checkEntries()
    })
  }

  // Function to handle deferred entry processing
  async function processDeferredEntry(): Promise<void> {
    if (!hasDeferredEntriesConfig) return

    // Wait for all non-deferred entries to be built
    await waitForNonDeferredEntries()

    // Call the onBeforeDeferredEntries callback once
    if (!onBeforeDeferredEntriesCalled) {
      onBeforeDeferredEntriesCalled = true

      if (nextConfig.experimental.onBeforeDeferredEntries) {
        if (!onBeforeDeferredEntriesPromise) {
          onBeforeDeferredEntriesPromise =
            nextConfig.experimental.onBeforeDeferredEntries()
        }
        await onBeforeDeferredEntriesPromise
      }
    } else if (onBeforeDeferredEntriesPromise) {
      // Wait for any in-progress callback
      await onBeforeDeferredEntriesPromise
    }
  }

  // Track whether HMR is pending - used to call callback once after HMR settles
  let hmrPendingDeferredCallback = false

  // Debounced function to call onBeforeDeferredEntries after HMR
  // This prevents rapid-fire calls when turbopack fires many update events
  // Use 500ms debounce to ensure all rapid updates are batched together
  const callOnBeforeDeferredEntriesAfterHMR = debounce(() => {
    // Only call if HMR triggered a need for the callback
    if (hasDeferredEntriesConfig && hmrPendingDeferredCallback) {
      hmrPendingDeferredCallback = false
      onBeforeDeferredEntriesCalled = true
      if (nextConfig.experimental.onBeforeDeferredEntries) {
        onBeforeDeferredEntriesPromise =
          nextConfig.experimental.onBeforeDeferredEntries()
      }
    }
  }, 500)

  const goSdk = goSdkOptions(projectPath, distDir, nextConfig)
  // The last written state of each Go endpoint: its stable descriptor path, or
  // none when compilation failed, and its issues. Executable hashes are not
  // needed: an import that starts using nextjs.org/go produces a compiler issue
  // until the SDK requirement is synchronized.
  const goEndpointStates = new Map<EntryKey, string>()
  // Turbopack recompiles a Go endpoint when any of its tracked inputs change,
  // including imported packages outside the route directories that the dev
  // server's file watcher sees. A source there can start importing nextjs.org/go,
  // which then fails to compile until go.mod requires it. Keep the go.mod
  // mapping current whenever an endpoint's result changes. Endpoints are also
  // written for requests that recompile nothing, so unchanged results are
  // skipped. Syncing writes nothing when nothing needs changing, so it cannot
  // loop; when it adds the requirement, Turbopack sees go.mod change.
  function syncGoSdkIfChanged(
    key: EntryKey,
    result: TurbopackResult<WrittenEndpoint>
  ) {
    if (!nextConfig.experimental.goRoutes || result.value.type !== 'native') {
      return
    }
    const state = [
      result.value.entryPath ?? '',
      ...result.issues.map(getIssueKey),
    ].join('\0')
    if (goEndpointStates.get(key) === state) return
    goEndpointStates.set(key, state)
    void ensureGoSdkQueued(goSdk)
  }

  function trackWrittenEndpoint(
    key: EntryKey,
    result: TurbopackResult<WrittenEndpoint>
  ) {
    currentWrittenEntrypoints.set(key, result.value)
    syncGoSdkIfChanged(key, result)
    assetMapper.setPathsForKey(key, result.value.clientPaths)
    serverAssetMapper.setPathsForKey(
      key,
      result.value.serverPaths.map(({ path }) => path)
    )
  }

  // Server HMR supports App Router entries on the Node.js runtime.
  function participatesInServerHmr(
    key: EntryKey,
    writtenEndpoint: WrittenEndpoint
  ): boolean {
    return (
      !!serverFastRefresh &&
      splitEntryKey(key).type === 'app' &&
      writtenEndpoint.type !== 'edge' &&
      writtenEndpoint.type !== 'native'
    )
  }

  function clearRequireCache(
    key: EntryKey,
    writtenEndpoint: WrittenEndpoint,
    {
      force,
    }: {
      // Always clear the cache, don't check if files have changed
      force?: boolean
    } = {}
  ): boolean {
    if (writtenEndpoint.type === 'native') return false
    if (force) {
      for (const { path, contentHash } of writtenEndpoint.serverPaths) {
        // We ignore source maps
        if (path.endsWith('.map')) continue
        const localKey = `${key}:${path}`
        serverPathState.set(localKey, contentHash)
        serverPathState.set(path, contentHash)
      }
    } else {
      // Figure out if the server files have changed
      let hasChange = false
      const currentPaths = new Set<string>()
      for (const { path, contentHash } of writtenEndpoint.serverPaths) {
        // We ignore source maps
        if (path.endsWith('.map')) continue
        currentPaths.add(path)
        const localKey = `${key}:${path}`
        const localHash = serverPathState.get(localKey)
        const globalHash = serverPathState.get(path)
        if (
          (localHash && localHash !== contentHash) ||
          (globalHash && globalHash !== contentHash)
        ) {
          hasChange = true
          serverPathState.set(localKey, contentHash)
          serverPathState.set(path, contentHash)
        } else {
          if (!localHash) {
            serverPathState.set(localKey, contentHash)
          }
          if (!globalHash) {
            serverPathState.set(path, contentHash)
          }
        }
      }

      const localKeyPrefix = `${key}:`
      for (const pathKey of serverPathState.keys()) {
        if (
          pathKey.startsWith(localKeyPrefix) &&
          !currentPaths.has(pathKey.slice(localKeyPrefix.length))
        ) {
          serverPathState.delete(pathKey)
          hasChange = true
        }
      }

      if (!hasChange) {
        return false
      }
    }

    // Edge does not participate in server HMR.
    if (writtenEndpoint.type === 'edge') {
      void clearAllModuleContexts()
    }

    const serverPaths = writtenEndpoint.serverPaths.map(({ path: p }) =>
      join(distDir, p)
    )

    const usesServerHmr = participatesInServerHmr(key, writtenEndpoint)

    const serverChunksPrefix = SERVER_HMR_CHUNKS_DIR + sep
    const filesToDelete: string[] = []
    for (const file of serverPaths) {
      clearModuleContext(file)

      const relativePath = relative(distDir, file)
      if (
        // For Pages Router, edge routes, middleware, and any entry not
        // participating in server HMR: clear the sharedCache in
        // evalManifest(), Node.js require.cache, and edge runtime module
        // contexts.
        force ||
        !usesServerHmr ||
        !relativePath.startsWith(serverChunksPrefix)
      ) {
        filesToDelete.push(file)
      }
    }
    deleteCache(filesToDelete)
    // Re-evaluating a runtime that server HMR also uses replaces its HMR handler, so the
    // modules that server HMR entries loaded in the previous instance stop receiving updates.
    if (
      !usesServerHmr &&
      filesToDelete.some(
        (file) =>
          relative(distDir, file).startsWith(serverChunksPrefix) &&
          basename(file) === TURBOPACK_RUNTIME_FILE
      )
    ) {
      serverHmr?.invalidate()
    }

    // Reset the fetch patch so patchFetch() can re-wrap on the next request.
    if (serverPaths.length > 0) {
      resetFetch()
    }

    // Clear Turbopack's chunk-loading cache so chunks are re-required from disk on
    // the next request.
    //
    // For App Router with server HMR, this is normally skipped as server HMR
    // manages module updates in-place. However, it *is* required when force is `true`
    // (like for .env file or tsconfig changes).
    if (
      (!usesServerHmr || force) &&
      typeof __next__clear_chunk_cache__ === 'function'
    ) {
      __next__clear_chunk_cache__()
    }

    return true
  }

  const startBuilding: StartBuilding = (id, requestUrl, forceRebuild) => {
    if (isShuttingDown || (!forceRebuild && readyIds.has(id))) {
      return () => {}
    }
    const isFirst = building.size === 0
    const build = {}
    building.add(build)
    if (isFirst) {
      if (id && id !== 'initial') {
        compileSpan = trace('compile-path', undefined, {
          trigger: formatCompileTrigger(id),
        })
      }
      consoleStore.setState(
        {
          loading: true,
          trigger: id,
          url: requestUrl,
        } as OutputState,
        true
      )
    }
    return function finishBuilding(succeeded) {
      if (!building.delete(build)) return
      if (succeeded) readyIds.add(id)
      if (building.size === 0) {
        stopCompileSpan()
        hmrEventHappened = false
        consoleStore.setState(
          {
            loading: false,
          } as OutputState,
          true
        )
      }
    }
  }

  let hmrEventHappened = false
  // A counter identifying the current version of the server component output, included
  // by `"use cache"` in dev cache keys so that cached entries revalidate after
  // an edit. It advances once per HMR change event (for App Router pages that
  // is an RSC change, which is what a cached render depends on), independent of
  // how many clients are connected. It deliberately does not advance on `BUILT`
  // messages: those are sent per connected client on every compilation, so
  // advancing there would both churn the hash without an edit and fail to
  // advance it at all when no client is connected.
  let serverComponentsHmrRefreshVersion = 0
  let clientHmrVersion = 0
  let clientHmrEventHappened = false
  // Undefined until the first entrypoints emission. That one has nothing to
  // compare against, so every route it lists would look added.
  let previousRouteKeys: Set<string> | undefined

  // HACK: Defer sending `building` messages. Turbopack emits a compile pass for every
  // foreground-job cycle, including empty no-op recompiles scheduled by
  // request/render activity that changed no files. This allows us to prevent
  // sending them if we quickly get a `built` message after a `building` message.
  const pendingBuilding = new DeferredEmit()

  const clientsWithoutHtmlRequestId = new Set<ws>()
  const clientsByHtmlRequestId = new Map<string, ws>()
  const runtimeErrorStates =
    nextConfig.experimental.exposeRuntimeErrorsToHMR ||
    Boolean(process.env.__NEXT_EXPOSE_RUNTIME_ERRORS_TO_HMR)
      ? new Map<string, RuntimeErrorStateMessage>()
      : null
  const cacheStatusesByHtmlRequestId = new Map<string, ServerCacheStatus>()
  const clientStates = new WeakMap<ws, ClientState>()

  function sendToClient(client: ws, message: HmrMessageSentToBrowser) {
    const data =
      typeof message.type === 'number'
        ? createBinaryHmrMessageData(message)
        : JSON.stringify(message)

    client.send(data)
  }

  let hasVulnerabilityInsight = false
  opts.hasVulnerabilityInsight.then((enabled) => {
    if (enabled) {
      hasVulnerabilityInsight = true
      for (const client of [
        ...clientsWithoutHtmlRequestId,
        ...clientsByHtmlRequestId.values(),
      ]) {
        sendToClient(client, {
          type: HMR_MESSAGE_SENT_TO_BROWSER.VULNERABILITY_INSIGHT,
          hasVulnerabilityInsight: true,
        })
      }
    }
  })

  let updateInProgress = false
  let pendingServerComponentChanges = false
  let pendingServerComponentChangesTimeout: NodeJS.Timeout | undefined

  // Tell browsers to refetch RSC (soft refresh, not full page reload).
  // Skip while there are outstanding compilation errors: an RSC refetch would
  // 500 and force a full-page navigation, losing client state (e.g. recovering
  // from a syntax error). A subsequent successful compile/apply fires this
  // again to refresh.
  function notifyServerComponentChanges() {
    if (hasCompilationErrors()) return
    sendHmr('server-component-changes', {
      type: HMR_MESSAGE_SENT_TO_BROWSER.SERVER_COMPONENT_CHANGES,
    })
  }

  // Each announcement makes every client refetch its page, so an update's
  // changes are announced once, on the update's end.
  function handleServerComponentChanges() {
    pendingServerComponentChanges = true
    // Change events and update start/end messages are delivered separately,
    // so a change can be observed before its update's start. Wait for the
    // update's end, but don't lose the change if no update follows (it was
    // observed after its update's end).
    if (!updateInProgress && !pendingServerComponentChangesTimeout) {
      pendingServerComponentChangesTimeout = setTimeout(
        flushServerComponentChanges,
        SERVER_COMPONENT_CHANGES_FALLBACK_MS
      )
    }
  }

  function flushServerComponentChanges() {
    clearTimeout(pendingServerComponentChangesTimeout)
    pendingServerComponentChangesTimeout = undefined
    // While errors block announcing them, the changes stay pending until a
    // flush without compilation errors announces them.
    if (pendingServerComponentChanges && !hasCompilationErrors()) {
      pendingServerComponentChanges = false
      notifyServerComponentChanges()
    }
  }

  function hasCompilationErrors() {
    for (const [, issueMap] of currentEntryIssues) {
      if (
        [...issueMap.values()].filter((i) => i.severity !== 'warning').length >
        0
      ) {
        return true
      }
    }
    return false
  }

  function sendEnqueuedMessages() {
    if (hasCompilationErrors()) {
      // During compilation errors we want to delay the HMR events until errors are fixed
      return
    }

    for (const client of [
      ...clientsWithoutHtmlRequestId,
      ...clientsByHtmlRequestId.values(),
    ]) {
      const state = clientStates.get(client)
      if (!state) {
        continue
      }

      for (const [, issueMap] of state.clientIssues) {
        if (
          [...issueMap.values()].filter((i) => i.severity !== 'warning')
            .length > 0
        ) {
          // During compilation errors we want to delay the HMR events until errors are fixed
          return
        }
      }

      for (const message of state.messages.values()) {
        sendToClient(client, message)
      }
      state.messages.clear()

      if (state.turbopackUpdates.length > 0) {
        sendToClient(client, {
          type: HMR_MESSAGE_SENT_TO_BROWSER.TURBOPACK_MESSAGE,
          data: state.turbopackUpdates,
          hmrVersion: String(clientHmrVersion),
        })
        state.turbopackUpdates.length = 0
      }
    }
  }
  const sendEnqueuedMessagesDebounce = debounce(sendEnqueuedMessages, 2)

  function markClientHmrChange() {
    if (!clientHmrEventHappened) {
      clientHmrVersion++
      clientHmrEventHappened = true
    }
  }

  const sendHmr: SendHmr = (id: string, message: HmrMessageSentToBrowser) => {
    pendingBuilding.flush()

    if (message.type === HMR_MESSAGE_SENT_TO_BROWSER.CLIENT_CHANGES) {
      // Pages already observes client output before a browser subscribes.
      markClientHmrChange()
    }
    if (message.type === HMR_MESSAGE_SENT_TO_BROWSER.SERVER_COMPONENT_CHANGES) {
      markClientHmrChange()
      message.hmrVersion = String(clientHmrVersion)
    }

    hmrEventHappened = true

    for (const client of [
      ...clientsWithoutHtmlRequestId,
      ...clientsByHtmlRequestId.values(),
    ]) {
      clientStates.get(client)?.messages.set(id, message)
    }
    sendEnqueuedMessagesDebounce()
  }

  function sendTurbopackMessage(payload: TurbopackUpdate) {
    // TODO(PACK-2049): For some reason we end up emitting hundreds of issues messages on bigger apps,
    //   a lot of which are duplicates.
    //   They are currently not handled on the client at all, so might as well not send them for now.
    payload.diagnostics = []
    payload.issues = []
    pendingBuilding.flush()

    for (const client of [
      ...clientsWithoutHtmlRequestId,
      ...clientsByHtmlRequestId.values(),
    ]) {
      clientStates.get(client)?.turbopackUpdates.push(payload)
    }

    markClientHmrChange()
    hmrEventHappened = true
    sendEnqueuedMessagesDebounce()
  }

  async function subscribeToClientHmrChanges(
    key: EntryKey,
    endpoint: Endpoint
  ) {
    const existing = changeSubscriptions.get(key)
    if (existing) {
      // Its owner handles setup failures using the existing HMR error path.
      await existing.catch(() => {})
      return
    }

    const changedPromise = endpoint.clientChanged()
    changeSubscriptions.set(key, changedPromise)
    const isCurrent = () => changeSubscriptions.get(key) === changedPromise
    // No browser message or server cache invalidation: connected clients
    // still receive ordinary CSS/JS HMR through their chunk subscriptions.
    const listener: ChangeListener = {
      endpoint,
      server: false,
      onChange: markClientHmrChange,
    }
    setChangeListener(key, listener)
    let changed: Awaited<typeof changedPromise>
    try {
      // Resolves after the native baseline is established, not when consumption
      // ends. HTML must not be served while listening is still being set up.
      changed = await changedPromise
    } catch (error) {
      deleteChangeListener(key, listener)
      if (!isCurrent()) {
        return
      }
      changeSubscriptions.delete(key)
      sendHmr(key, {
        type: HMR_MESSAGE_SENT_TO_BROWSER.RELOAD_PAGE,
        data: `error in ${key} client subscription: ${error}`,
      })
      return
    }

    void (async () => {
      try {
        for await (const _change of changed) {
          if (!isCurrent()) {
            await changed.return?.()
            continue
          }
          markClientHmrChange()
        }
      } catch (error) {
        if (!isCurrent()) {
          return
        }
        sendHmr(key, {
          type: HMR_MESSAGE_SENT_TO_BROWSER.RELOAD_PAGE,
          data: `error in ${key} client subscription: ${error}`,
        })
      } finally {
        if (isCurrent()) {
          changeSubscriptions.delete(key)
        }
        deleteChangeListener(key, listener)
      }
    })()
  }

  async function subscribeToClientChanges(
    key: EntryKey,
    includeIssues: boolean,
    endpoint: Endpoint,
    createMessage: (
      change: TurbopackResult<void>,
      hash: string
    ) => Promise<HmrMessageSentToBrowser> | HmrMessageSentToBrowser | void,
    onError?: (
      error: Error
    ) => Promise<HmrMessageSentToBrowser> | HmrMessageSentToBrowser | void
  ) {
    if (changeSubscriptions.has(key)) {
      return
    }

    const { side } = splitEntryKey(key)

    const changedPromise = endpoint[`${side}Changed`](includeIssues)
    changeSubscriptions.set(key, changedPromise)
    const isCurrent = () => changeSubscriptions.get(key) === changedPromise
    const listener: ChangeListener = {
      endpoint,
      server: side === 'server',
      onChange: async (change) => {
        if (!isCurrent()) {
          return
        }
        clearServerRuntimeErrors()
        // TODO: Get an actual content hash from Turbopack.
        const message = await createMessage(
          change,
          String(++serverComponentsHmrRefreshVersion)
        )
        // The subscription can have been replaced while the message was
        // created, and then its replacement reports the entry from then on.
        if (message && isCurrent()) {
          sendHmr(key, message)
        }
      },
    }
    // Before the baseline, so that an import activated meanwhile subscribes to this listener.
    setChangeListener(key, listener)
    try {
      const changed = await changedPromise

      for await (const change of changed) {
        // A change delivered before the subscription was replaced belongs to
        // a version of the entry that is gone.
        if (!isCurrent()) {
          await changed.return?.()
          continue
        }
        processIssues(currentEntryIssues, key, change, false, true)
        await listener.onChange(change)
      }
    } catch (e) {
      if (!isCurrent()) {
        return
      }
      changeSubscriptions.delete(key)
      const payload = await onError?.(e as Error)
      if (payload && !changeSubscriptions.has(key)) {
        sendHmr(key, payload)
      }
      return
    } finally {
      deleteChangeListener(key, listener)
    }
    if (isCurrent()) {
      changeSubscriptions.delete(key)
    }
  }

  function setChangeListener(key: EntryKey, listener: ChangeListener) {
    const previous = changeListeners.get(key)
    if (previous) {
      deleteChangeListener(key, previous)
    }
    changeListeners.set(key, listener)
    for (const lazyKey of activatedLazyKeys.get(key) ?? []) {
      void subscribeToLazyChange(key, lazyKey)
    }
  }

  function deleteChangeListener(key: EntryKey, listener: ChangeListener) {
    if (changeListeners.get(key) === listener) {
      changeListeners.delete(key)
    }
    for (const [id, subscription] of lazyChangeSubscriptions) {
      if (subscription.listener === listener) {
        lazyChangeSubscriptions.delete(id)
        subscription.changed.then(
          (changed) => changed.return?.(),
          () => {}
        )
      }
    }
  }

  // Activating a lazily compiled dynamic import changes the output of the entries that import it
  // without any of their sources changing, so their change subscriptions don't include what is
  // behind the import. Its own subscription starts after the activation and reports later changes
  // to the entries' subscriptions. `side` is where `chunkPath` is loaded.
  async function subscribeToLazyChanges(
    chunkPath: string,
    keys: EntryKey[],
    side: 'client' | 'server'
  ) {
    const lazyKey = chunkPath.match(/lazy-compilation-[0-9a-f]{16}/)?.[0]
    if (!lazyKey) {
      return
    }
    const entryKeys = new Set<EntryKey>()
    for (const key of keys) {
      const { type, page } = splitEntryKey(key)
      entryKeys.add(getEntryKey(type, side, page))
    }
    await Promise.all(
      [...entryKeys].map((key) => {
        let lazyKeys = activatedLazyKeys.get(key)
        if (!lazyKeys) {
          lazyKeys = new Set()
          activatedLazyKeys.set(key, lazyKeys)
        }
        lazyKeys.add(lazyKey)
        // Without a listener yet, `setChangeListener` subscribes once there is one.
        return subscribeToLazyChange(key, lazyKey)
      })
    )
  }

  async function subscribeToLazyChange(key: EntryKey, lazyKey: string) {
    const listener = changeListeners.get(key)
    if (!listener) {
      return
    }
    const id = `${key} ${lazyKey}`
    const existing = lazyChangeSubscriptions.get(id)
    if (existing?.listener === listener) {
      await existing.changed.catch(() => {})
      return
    }

    const changedPromise = listener.endpoint.lazyChanged(
      listener.server,
      lazyKey
    )
    const subscription = { listener, changed: changedPromise }
    lazyChangeSubscriptions.set(id, subscription)
    let changed: Awaited<typeof changedPromise>
    try {
      changed = await changedPromise
    } catch (error) {
      lazyChangeSubscriptions.delete(id)
      sendHmr(key, {
        type: HMR_MESSAGE_SENT_TO_BROWSER.RELOAD_PAGE,
        data: `error in ${key} lazy subscription: ${error}`,
      })
      return
    }

    void (async () => {
      try {
        for await (const change of changed) {
          if (changeListeners.get(key) !== listener) {
            break
          }
          await listener.onChange(change)
        }
      } catch (error) {
        sendHmr(key, {
          type: HMR_MESSAGE_SENT_TO_BROWSER.RELOAD_PAGE,
          data: `error in ${key} lazy subscription: ${error}`,
        })
      } finally {
        if (lazyChangeSubscriptions.get(id) === subscription) {
          lazyChangeSubscriptions.delete(id)
        }
      }
    })()
  }

  async function unsubscribeFromClientChanges(key: EntryKey) {
    const subscriptionPromise = changeSubscriptions.get(key)
    // Remove the subscription before ending it so that a change it already
    // delivered is dropped instead of reporting the removed entry's issues
    // again, and a replacement added while awaiting return() isn't removed.
    changeSubscriptions.delete(key)
    const listener = changeListeners.get(key)
    if (listener) {
      deleteChangeListener(key, listener)
    }
    currentEntryIssues.delete(key)
    const subscription = await subscriptionPromise?.catch(() => undefined)
    await subscription?.return?.()
  }

  async function subscribeToClientHmrEvents(client: ws, id: string) {
    const key = getEntryKey('assets', 'client', id)
    if (!hasEntrypointForKey(currentEntrypoints, key, assetMapper)) {
      // maybe throw an error / force the client to reload?
      return
    }

    const state = clientStates.get(client)
    if (!state || state.subscriptions.has(id)) {
      return
    }

    const subscription = project!.clientHmrEvents(id)
    state.subscriptions.set(id, subscription)

    // Baseline capture and subscription setup are not atomic, so the first
    // emission can be a real update. Ignore only the usual issues-only result.
    try {
      const initial = await subscription.next()
      if (!initial.done && initial.value.value.type !== 'issues') {
        processIssues(state.clientIssues, key, initial.value, false, true)
        sendTurbopackMessage(initial.value.value)
      }

      for await (const data of subscription) {
        processIssues(state.clientIssues, key, data, false, true)
        if (data.value.type !== 'issues') {
          sendTurbopackMessage(data.value)
        }
      }
    } catch (e) {
      // The client might be using an HMR session from a previous server, tell them
      // to fully reload the page to resolve the issue. We can't use
      // `hotReloader.send` since that would force every connected client to
      // reload, only this client is out of date.
      const reloadMessage: ReloadPageMessage = {
        type: HMR_MESSAGE_SENT_TO_BROWSER.RELOAD_PAGE,
        data: `error in HMR event subscription for ${id}: ${e}`,
      }
      sendToClient(client, reloadMessage)
      client.close()
      return
    }
  }

  function unsubscribeFromClientHmrEvents(client: ws, id: string) {
    const state = clientStates.get(client)
    if (!state) {
      return
    }

    const subscription = state.subscriptions.get(id)
    subscription?.return!()

    const key = getEntryKey('assets', 'client', id)
    state.clientIssues.delete(key)
  }

  // Strict route-matching problems and the Pages Router file checks are
  // top-level issues that still leave routes to serve, and the handler prints
  // top-level issues only when no routes are returned. Print them (and the
  // looseRouteMatching hint) when they change, as the old route watcher did.
  function reportRouteStructureIssues(issues: Issue[]) {
    const routeIssues = issues.filter(
      (issue) => isStrictRouteMatchingIssue(issue) || isPagesFileIssue(issue)
    )
    const signature = routeIssues.map(formatIssue).join('\n')
    if (signature === previousRouteStructureIssues) return
    previousRouteStructureIssues = signature
    if (routeIssues.length === 0) return
    printBuildErrors({ value: undefined, issues: routeIssues }, true, {
      strictRouteMatchingDefaultWarning:
        getStrictRouteMatchingDefaultWarning(nextConfig),
    })
  }

  let nativeRoutePages: ReadonlySet<string> | undefined
  let previousGoEntries: string | undefined
  const nativeRouteListeners = new Set<(pages: ReadonlySet<string>) => void>()

  async function handleEntrypointsSubscription() {
    for await (const entrypoints of entrypointsSubscription) {
      if (!currentEntriesHandlingResolve) {
        currentEntriesHandling = new Promise(
          // eslint-disable-next-line no-loop-func
          (resolve) => (currentEntriesHandlingResolve = resolve)
        )
      }

      // Route additions and removals may not invalidate a compiled entry, so
      // every update after the first clears the recorded server errors, as the
      // Webpack route watcher does on each change after its initial scan.
      if (routeSnapshot) clearServerRuntimeErrors()

      // Always process issues/diagnostics, even if there are no entrypoints yet
      processTopLevelIssues(currentTopLevelIssues, entrypoints)

      // A route-structure error can prevent constructing endpoints. Keep the
      // last valid routes; route types also wait until the error is fixed.
      if (!('routes' in entrypoints.value)) {
        printBuildErrors(entrypoints, true, {
          strictRouteMatchingDefaultWarning:
            getStrictRouteMatchingDefaultWarning(nextConfig),
        })

        await routePublisher.publish(hotReloader)
        currentEntriesHandlingResolve!()
        currentEntriesHandlingResolve = undefined
        continue
      }

      reportRouteStructureIssues(entrypoints.issues)

      try {
        routeSnapshot = routePublisher.install(entrypoints.value)
      } catch (error) {
        // Keep both routing and compiler state from the last valid update.
        // At startup they remain empty until the user fixes the invalid routes.
        // The old route watcher logged this failure the same way under both
        // bundlers. setHmrServerError, which Webpack uses for strict
        // route-matching errors, does nothing in this hot reloader yet; those
        // errors arrive as issues (reportRouteStructureIssues above).
        Log.warn('Failed to reload dynamic routes:', error)
        // Route types stay with the routes the router still serves.
        await routePublisher.publish(hotReloader)
        currentEntriesHandlingResolve!()
        currentEntriesHandlingResolve = undefined
        continue
      }
      // Only valid Rust entrypoint snapshots replace the active Go route set.
      // Original names retain route groups and distinguish Go-to-JS replacement.
      nativeRoutePages = new Set(
        [...entrypoints.value.routes.values()].flatMap((route) =>
          route.type === 'app-route-go' ? [route.originalName] : []
        )
      )
      for (const listener of nativeRouteListeners) listener(nativeRoutePages)
      // A Go route or Proxy file added after startup can import next/go. Add
      // the go.mod requirement before it is compiled, as the Webpack watcher
      // does when a .go file changes. Edits to existing Go sources are covered
      // when their endpoints are written (syncGoSdkIfChanged).
      const goEntries = [
        ...nativeRoutePages,
        ...(entrypoints.value.middleware ? ['/proxy'] : []),
      ]
        .sort()
        .join('\n')
      if (nextConfig.experimental.goRoutes && goEntries !== previousGoEntries) {
        previousGoEntries = goEntries
        void ensureGoSdkQueued(goSdk)
      }
      routeGeneration++
      const routes = new Set(routeSnapshot.sortedRoutes)
      const prevRouteKeys = previousRouteKeys
      const addedRoutes = prevRouteKeys
        ? [...routes.keys()].filter((route) => !prevRouteKeys.has(route))
        : []
      const removedRoutes = prevRouteKeys
        ? [...prevRouteKeys].filter((route) => !routes.has(route))
        : []
      previousRouteKeys = routes

      await handleEntrypoints({
        entrypoints: {
          ...entrypoints,
          value:
            nextConfig.output === 'export'
              ? { ...entrypoints.value, middleware: undefined }
              : entrypoints.value,
        },

        currentEntrypoints,

        currentEntryIssues,
        manifestLoader,
        devRewrites: opts.fsChecker.rewrites,
        productionRewrites: undefined,
        logErrors: true,

        dev: {
          assetMapper,
          changeSubscriptions,
          clients: [
            ...clientsWithoutHtmlRequestId,
            ...clientsByHtmlRequestId.values(),
          ],
          clientStates,
          serverFields,

          hooks: {
            handleWrittenEndpoint: (id, result, forceDeleteCache) => {
              currentWrittenEntrypoints.set(id, result.value)
              syncGoSdkIfChanged(id, result)
              return clearRequireCache(id, result.value, {
                force: forceDeleteCache,
              })
            },
            loadNativeMiddleware: async (entryPath) => {
              // Turbopack records proxy.go's static Config in the descriptor it
              // just wrote. Source-level static info has no Go matchers.
              const proxyPath = join(
                projectPath,
                opts.isSrcDir ? 'src' : '',
                'proxy.go'
              )
              let matchers: ProxyMatcher[]
              try {
                // A failed compile may leave a previous descriptor on disk. Do
                // not reload it or keep its matchers while the proxy is invalid.
                if (!entryPath) {
                  throw new Error(`Failed to compile ${proxyPath}`)
                }
                matchers = (
                  await readGoProxyConfig(
                    join(distDir, 'server', 'middleware.native.json'),
                    proxyPath,
                    nextConfig
                  )
                ).matchers
                serverFields.goProxyConfigError = undefined
              } catch (error) {
                // Fail requests through ensureMiddleware's ModuleBuildError until
                // a successful compile clears the error. Match every path: matching
                // nothing would serve routes the proxy protects, and keeping the
                // previous matchers would run it with a configuration that no
                // longer applies.
                const message =
                  error instanceof Error ? error.message : String(error)
                // Rust compilation and static-value errors are already recorded by
                // processMiddleware. Only Next.js descriptor/schema validation can
                // fail here after a successful native compilation.
                if (entryPath) Log.error(message)
                serverFields.goProxyConfigError = message
                matchers = [{ regexp: '^/.*$', originalSource: '/:path*' }]
              }
              serverFields.middleware = {
                page: '/',
                matchers,
                runtime: 'go',
                nativeEntry: 'middleware.native.json',
              }
              opts.fsChecker.middlewareMatcher = getGoProxyMatcher(matchers)
              // The filesystem watcher can run before native compilation
              // finishes. Publish the compiled matchers to the render server
              // as well, so its middleware check uses this same configuration.
              await propagateServerField(
                opts,
                'middleware',
                serverFields.middleware
              )
            },
            propagateServerField: async (field, value) => {
              if (field === 'middleware') {
                // A Go proxy's matchers carry conditions that Go evaluates on
                // the raw request headers, as loadNativeMiddleware sets up.
                opts.fsChecker.middlewareMatcher = value?.matchers
                  ? value.runtime === 'go'
                    ? getGoProxyMatcher(value.matchers)
                    : getMiddlewareRouteMatcher(value.matchers)
                  : undefined
              }
              await propagateServerField(opts, field, value)
            },
            sendHmr,
            startBuilding,
            subscribeToChanges: subscribeToClientChanges,
            unsubscribeFromChanges: unsubscribeFromClientChanges,
            unsubscribeFromHmrEvents: unsubscribeFromClientHmrEvents,
          },
        },
      })

      await routePublisher.publish(hotReloader, entrypoints.value, true)

      if (addedRoutes.length > 0 || removedRoutes.length > 0) {
        // When the list of routes changes a new manifest should be fetched for Pages Router.
        hotReloader.send({
          type: HMR_MESSAGE_SENT_TO_BROWSER.DEV_PAGES_MANIFEST_UPDATE,
          data: [
            {
              devPagesManifest: true,
            },
          ],
        })
      }

      for (const route of addedRoutes) {
        hotReloader.send({
          type: HMR_MESSAGE_SENT_TO_BROWSER.ADDED_PAGE,
          data: [route],
        })
      }

      for (const route of removedRoutes) {
        hotReloader.send({
          type: HMR_MESSAGE_SENT_TO_BROWSER.REMOVED_PAGE,
          data: [route],
        })
      }

      currentEntriesHandlingResolve!()
      currentEntriesHandlingResolve = undefined
    }
  }

  await mkdir(join(distDir, 'server'), { recursive: true })
  await mkdir(join(distDir, 'static', buildId), { recursive: true })
  // The `package.json` of the distDir (ensuring commonjs handling) is written
  // by Turbopack when creating the project.

  const middlewares = [
    getOverlayMiddleware({
      project,
      projectPath,
      isSrcDir: opts.isSrcDir,
    }),
    getSourceMapMiddleware(project),
    getDevOverlayFontMiddleware(),
    getDisableDevIndicatorMiddleware(),
    getRestartDevServerMiddleware({
      telemetry: opts.telemetry,
      turbopackProject: project,
    }),
    devToolsConfigMiddleware({
      distDir,
      sendUpdateSignal: (data) => {
        hotReloader.send({
          type: HMR_MESSAGE_SENT_TO_BROWSER.DEVTOOLS_CONFIG,
          data,
        })
      },
    }),
    getAttachNodejsDebuggerMiddleware(),
    ...(nextConfig.experimental.mcpServer
      ? [
          getMcpMiddleware({
            projectPath,
            distDir,
            nextConfig,
            pagesDir: opts.pagesDir,
            appDir: opts.appDir,
            sendHmrMessage: (message) => hotReloader.send(message),
            getActiveConnectionCount: () =>
              clientsWithoutHtmlRequestId.size + clientsByHtmlRequestId.size,
            getCompilationErrors: async () => getAllCompilationErrors(false),
            getDevServerUrl: () => process.env.__NEXT_PRIVATE_ORIGIN,
            getTurbopackProject: () => project,
            compileRoute: async ({ routeSpecifier, path }) => {
              // Resolve the caller's input to a concrete route specifier. The
              // path-mode branch reuses the dev router's own live route table
              // (opts.fsChecker) — the same one resolve-routes.ts consults on
              // every incoming HTTP request — so first-match ordering and live
              // route updates are inherited for free.
              let page: string
              if (routeSpecifier != null) {
                page = routeSpecifier
              } else if (path != null) {
                const resolved = resolvePathToRoute(path, {
                  appFiles: opts.fsChecker.appFiles,
                  pageFiles: opts.fsChecker.pageFiles,
                  dynamicRoutes: opts.fsChecker.getDynamicRoutes(),
                })
                if ('notFound' in resolved) {
                  const err: NodeJS.ErrnoException = new Error(
                    `no route matched for path "${resolved.pathname}"`
                  )
                  err.code = 'ENOENT'
                  throw err
                }
                page = resolved.routeSpecifier
              } else {
                // Tool handler rejects the empty case; defend the boundary.
                throw new Error(
                  'compileRoute: either routeSpecifier or path is required'
                )
              }

              const ensureOpts = {
                page,
                // Compile both server and client bundles, matching what happens
                // on a real page navigation. Client-only compilation isn't a
                // meaningful MCP use case so we don't expose it as a knob.
                clientOnly: false,
                // Skip wiring HMR subscriptions: there is no client to receive
                // updates for routes compiled this way, and these subscriptions
                // are never unsubscribed (see TODOs in handleRouteType).
                subscribeToChanges: false,
              }

              // Snapshot the current issue maps before compilation so we can
              // identify which entry keys were added or updated by this call.
              // processIssues always creates a new Map() reference, so identity
              // comparison detects changes even for re-compilations.
              const snapshotBefore = new Map(currentEntryIssues)

              // For app-page routes, processIssues is called with throwIssue=true,
              // meaning it throws ModuleBuildError when there are compile errors—but
              // it still writes the issues into currentEntryIssues before throwing.
              // Catch ModuleBuildError so we can read those issues and return them
              // as structured output rather than propagating the throw.
              let moduleBuildError: ModuleBuildError | undefined
              try {
                await hotReloader.ensurePage(ensureOpts)
              } catch (err) {
                if (err instanceof ModuleBuildError) {
                  moduleBuildError = err
                } else {
                  throw err
                }
              }

              const rawIssues = []
              for (const [key, issueMap] of currentEntryIssues) {
                if (snapshotBefore.get(key) !== issueMap) {
                  rawIssues.push(...issueMap.values())
                }
              }

              // If ensurePage threw ModuleBuildError but we found no new issues in
              // the map (shouldn't happen, but be safe), re-surface the original
              // error so its message and stack are preserved.
              if (moduleBuildError && rawIssues.length === 0) {
                throw moduleBuildError
              }

              return {
                routeSpecifier: page,
                issues: formatCompilationIssues(rawIssues),
              }
            },
          }),
        ]
      : []),
  ]

  setStackFrameResolver(async (request) => {
    return getOriginalStackFrames({
      project,
      projectPath,
      isServer: request.isServer,
      isEdgeServer: request.isEdgeServer,
      isAppDirectory: request.isAppDirectory,
      frames: request.frames,
    })
  })

  let resolvedVersionInfo: VersionInfo | undefined
  let versionInfoRequested = false
  // This fetch is not kicked off eagerly because the first `fetch()` in
  // Node.js adds roughly 20ms main-thread blocking to load the SSL certificate cache
  // We don't want that blocking time to be in the hot path for the `ready in` logging.
  // Instead, `startVersionInfoRequest()` kicks it off lazily when the first HMR
  // client connects. The registry request is never awaited: until it resolves,
  // clients get a placeholder in `sync`, and every connected client receives
  // the resolved info in a `versionInfo` message. Otherwise a slow registry
  // would delay `sync`, and with it the whole dev overlay.
  const startVersionInfoRequest = () => {
    if (versionInfoRequested) return
    versionInfoRequested = true
    getVersionInfo()
      .then((versionInfo) => {
        resolvedVersionInfo = versionInfo
        for (const client of [
          ...clientsWithoutHtmlRequestId,
          ...clientsByHtmlRequestId.values(),
        ]) {
          sendToClient(client, {
            type: HMR_MESSAGE_SENT_TO_BROWSER.VERSION_INFO,
            versionInfo,
          })
        }
      })
      .catch((error) => {
        console.error(error)
      })
  }

  let devtoolsFrontendUrl: string | undefined
  const inspectorURLRaw = inspector.url()
  if (inspectorURLRaw !== undefined) {
    const inspectorURL = new URL(inspectorURLRaw)

    let debugInfo
    try {
      const debugInfoList = await fetch(
        `http://${inspectorURL.host}/json/list`
      ).then((res) => res.json())
      debugInfo = debugInfoList[0]
    } catch {}
    if (debugInfo) {
      devtoolsFrontendUrl = debugInfo.devtoolsFrontendUrl
    }
  }

  const hotReloader: NextJsHotReloaderInterface = {
    turbopackProject: project,
    onNativeRoutesChanged(listener) {
      nativeRouteListeners.add(listener)
      if (nativeRoutePages) listener(nativeRoutePages)
      return () => {
        nativeRouteListeners.delete(listener)
      }
    },
    activeWebpackConfigs: undefined,
    serverStats: null,
    edgeServerStats: null,
    async run(req, res, _parsedUrl) {
      // intercept page chunks request and ensure them with turbopack
      if (req.url?.startsWith('/_next/static/chunks/pages/')) {
        const params = matchNextPageBundleRequest(req.url)

        if (params) {
          const decodedPagePath = `/${params.path
            .map((param: string) => decodeURIComponent(param))
            .join('/')}`

          const denormalizedPagePath = denormalizePagePath(decodedPagePath)

          await hotReloader
            .ensurePage({
              page: denormalizedPagePath,
              clientOnly: false,
              definition: undefined,
              url: req.url,
            })
            .catch(console.error)
        }
      }

      // Requesting the manifest chunk of a lazily compiled dynamic import is what activates it,
      // so the owning entrypoints have to be rebuilt before the static handler reads it off disk.
      if (
        lazyDynamicImports &&
        req.url?.startsWith('/_next/static/chunks/') &&
        req.url.includes('lazy-compilation-')
      ) {
        // Turbopack names chunks relative to `/_next`, and so does `AssetMapper`.
        const chunkPath = decodeURIComponent(
          req.url.split('?')[0].slice('/_next/'.length)
        )
        const keys = assetMapper.getKeysByAsset(chunkPath)
        try {
          if (keys.length > 0 && (await project.activateLazyChunk(chunkPath))) {
            for (const key of keys) {
              const { type, page } = splitEntryKey(key)
              if (type === 'pages' && page === '_app') {
                // _app owns client chunks but has no route for ensurePage to rebuild.
                await currentEntriesHandling
                const endpoint = currentEntrypoints.global.app
                if (endpoint) {
                  const result = await endpoint.writeToDisk()
                  trackWrittenEndpoint(key, result)
                  clearRequireCache(key, result.value)
                  processIssues(currentEntryIssues, key, result, false, true)
                }
                continue
              }

              await hotReloader.ensurePage({
                page,
                clientOnly: false,
                definition: undefined,
                url: req.url,
              })
            }
            await subscribeToLazyChanges(chunkPath, keys, 'client')
          }
        } catch (err) {
          console.error(err)
        }
      }

      for (const middleware of middlewares) {
        let calledNext = false

        await middleware(req, res, () => {
          calledNext = true
        })

        if (!calledNext) {
          return { finished: true }
        }
      }

      // Request was not finished.
      return { finished: undefined }
    },

    // TODO: Figure out if socket type can match the NextJsHotReloaderInterface
    onHMR(req, socket: Socket, head, onUpgrade) {
      wsServer.handleUpgrade(req, socket, head, (client) => {
        const clientIssues: EntryIssuesMap = new Map()
        const subscriptions: Map<string, AsyncIterator<any>> = new Map()

        const htmlRequestId = req.url
          ? new URL(req.url, 'http://n').searchParams.get('id')
          : null

        // Clients with a request ID are inferred App Router clients. If Cache
        // Components is not enabled, we consider those legacy clients. Pages
        // Router clients are also considered legacy clients. TODO: Maybe mark
        // clients as App Router / Pages Router clients explicitly, instead of
        // inferring it from the presence of a request ID.
        if (htmlRequestId) {
          clientsByHtmlRequestId.set(htmlRequestId, client)
          const enableCacheComponents = nextConfig.cacheComponents
          if (enableCacheComponents) {
            onUpgrade(client, { isLegacyClient: false })
            const cacheStatus = cacheStatusesByHtmlRequestId.get(htmlRequestId)
            if (cacheStatus !== undefined) {
              sendToClient(client, {
                type: HMR_MESSAGE_SENT_TO_BROWSER.CACHE_INDICATOR,
                state: cacheStatus,
              })
              cacheStatusesByHtmlRequestId.delete(htmlRequestId)
            }
          } else {
            onUpgrade(client, { isLegacyClient: true })
          }

          connectReactDebugChannelForHtmlRequest(
            htmlRequestId,
            sendToClient.bind(null, client)
          )

          sendSerializedErrorsToClientForHtmlRequest(
            htmlRequestId,
            sendToClient.bind(null, client)
          )
        } else {
          clientsWithoutHtmlRequestId.add(client)
          onUpgrade(client, { isLegacyClient: true })
        }

        clientStates.set(client, {
          clientIssues,
          messages: new Map(),
          turbopackUpdates: [],
          hmrVersionChecked: false,
          subscriptions,
        })

        if (runtimeErrorStates) {
          for (const message of runtimeErrorStates.values()) {
            sendToClient(client, message)
          }
        }

        const runtimeErrorStateHandler =
          nextConfig.experimental.exposeRuntimeErrorsToHMR ||
          Boolean(process.env.__NEXT_EXPOSE_RUNTIME_ERRORS_TO_HMR)
            ? createRuntimeErrorStateHandler((message) =>
                hotReloader.send({ ...message, htmlRequestId })
              )
            : undefined

        client.on('close', () => {
          runtimeErrorStateHandler?.dispose()

          // Remove active subscriptions
          for (const subscription of subscriptions.values()) {
            subscription.return?.()
          }
          clientStates.delete(client)

          if (htmlRequestId) {
            // The document can have reconnected with another socket already.
            if (clientsByHtmlRequestId.get(htmlRequestId) === client) {
              clientsByHtmlRequestId.delete(htmlRequestId)
              deleteReactDebugChannelForHtmlRequest(htmlRequestId)
            }
          } else {
            clientsWithoutHtmlRequestId.delete(client)
          }
        })

        client.addEventListener('message', async ({ data }) => {
          const parsedData = JSON.parse(
            typeof data !== 'string' ? data.toString() : data
          )

          // Next.js messages
          switch (parsedData.event) {
            case 'span-end': {
              hotReloaderSpan.manualTraceChild(
                parsedData.spanName,
                msToNs(parsedData.startTime),
                msToNs(parsedData.endTime),
                parsedData.attributes
              )
              break
            }
            case 'client-hmr-latency': // { id, startTime, endTime, page, updatedModules, isPageHidden }
              hotReloaderSpan.manualTraceChild(
                parsedData.event,
                msToNs(parsedData.startTime),
                msToNs(parsedData.endTime),
                {
                  updatedModules: parsedData.updatedModules,
                  page: parsedData.page,
                  isPageHidden: parsedData.isPageHidden,
                }
              )
              break

            case 'client-error': // { errorCount, clientId }
            case 'client-warning': // { warningCount, clientId }
            case 'client-success': // { clientId }
            case 'server-component-reload-page': // { clientId }
            case 'client-reload-page': // { clientId }
            case 'client-removed-page': // { page }
            case 'client-full-reload': // { stackTrace, hadRuntimeError }
              const { hadRuntimeError, dependencyChain } = parsedData
              if (hadRuntimeError) {
                Log.warn(FAST_REFRESH_RUNTIME_RELOAD)
              }
              if (
                Array.isArray(dependencyChain) &&
                typeof dependencyChain[0] === 'string'
              ) {
                const cleanedModulePath = dependencyChain[0]
                  .replace(/^\[project\]/, '.')
                  .replace(/ \[.*\] \(.*\)$/, '')
                Log.warn(
                  `Fast Refresh had to perform a full reload when ${cleanedModulePath} changed. Read more: https://nextjs.org/docs/messages/fast-refresh-reload`
                )
              }
              break
            case 'client-added-page':
              // TODO
              break
            case 'browser-logs': {
              await receiveBrowserLogsTurbopack({
                entries: parsedData.entries,
                router: parsedData.router,
                sourceType: parsedData.sourceType,
                project,
                projectPath,
                distDir,
                config:
                  (nextConfig.logging &&
                    nextConfig.logging.browserToTerminal) ||
                  false,
              })
              break
            }
            case 'ping': {
              // Handle ping events to keep WebSocket connections alive
              // No-op - just acknowledge the ping
              break
            }

            case HMR_MESSAGE_SENT_TO_SERVER.RUNTIME_ERRORS: {
              void runtimeErrorStateHandler?.handle(parsedData).catch(() => {})
              break
            }

            case 'mcp-error-state-response': {
              handleErrorStateResponse(
                parsedData.requestId,
                parsedData.errorState,
                parsedData.url
              )
              break
            }

            case 'mcp-page-metadata-response': {
              handlePageMetadataResponse(
                parsedData.requestId,
                parsedData.segmentTrieData,
                parsedData.url
              )
              break
            }

            default:
              // Might be a Turbopack message...
              if (!parsedData.type) {
                throw new Error(`unrecognized HMR message "${data}"`)
              }
          }

          // Turbopack messages
          switch (parsedData.type) {
            case 'turbopack-subscribe': {
              // Check the version once per connection, on its first versioned subscription. That
              // catches updates missed through stale HTML or a dropped connection. Later mismatches
              // are skipped, since lazily compiling a chunk list advances the version without the
              // client missing an update.
              const state = clientStates.get(client)
              if (
                parsedData.hmrVersion !== undefined &&
                state &&
                !state.hmrVersionChecked
              ) {
                state.hmrVersionChecked = true
                if (parsedData.hmrVersion !== String(clientHmrVersion)) {
                  sendToClient(client, {
                    type: HMR_MESSAGE_SENT_TO_BROWSER.RELOAD_PAGE,
                    data: 'HMR hash mismatch',
                  })
                  break
                }
              }
              subscribeToClientHmrEvents(client, parsedData.path)
              break
            }

            case 'turbopack-unsubscribe':
              unsubscribeFromClientHmrEvents(client, parsedData.path)
              break

            default:
              if (!parsedData.event) {
                throw new Error(`unrecognized Turbopack HMR message "${data}"`)
              }
          }
        })

        const turbopackConnectedMessage: TurbopackConnectedMessage = {
          type: HMR_MESSAGE_SENT_TO_BROWSER.TURBOPACK_CONNECTED,
          data: { sessionId, hmrVersion: String(clientHmrVersion) },
        }
        sendToClient(client, turbopackConnectedMessage)

        startVersionInfoRequest()

        if (devIndicatorServerState.disabledUntil < Date.now()) {
          devIndicatorServerState.disabledUntil = 0
        }

        ;(async function () {
          const devToolsConfig = await getDevToolsConfig(distDir)

          // Collect the issues only after the await so that `sync` reflects the
          // current build state. Stale errors here would replace newer ones on
          // the client.
          const errors: CompilationError[] = []

          for (const entryIssues of currentEntryIssues.values()) {
            for (const issue of entryIssues.values()) {
              if (issue.severity !== 'warning') {
                errors.push({
                  message: formatIssue(issue),
                })
              } else {
                printNonFatalIssue(issue)
              }
            }
          }

          const syncMessage: SyncMessage = {
            type: HMR_MESSAGE_SENT_TO_BROWSER.SYNC,
            errors,
            warnings: [],
            hash: '',
            versionInfo: resolvedVersionInfo ?? getPendingVersionInfo(),
            hasVulnerabilityInsight,
            debug: {
              devtoolsFrontendUrl,
            },
            devIndicator: devIndicatorServerState,
            devToolsConfig,
            requestInsights:
              nextConfig.experimental.requestInsights ||
              isRequestInsightsEnabled()
                ? getRequestInsightsSnapshot()
                : undefined,
          }

          sendToClient(client, syncMessage)
        })()
      })
    },

    send(action) {
      if (
        runtimeErrorStates &&
        action.type === HMR_MESSAGE_SENT_TO_BROWSER.RUNTIME_ERRORS
      ) {
        if (action.errors.length === 0) {
          runtimeErrorStates.delete(action.clientId)
        } else {
          runtimeErrorStates.set(action.clientId, action)
        }
      }

      const payload = JSON.stringify(action)

      for (const client of [
        ...clientsWithoutHtmlRequestId,
        ...clientsByHtmlRequestId.values(),
      ]) {
        client.send(payload)
      }
    },

    getClientHmrVersion() {
      return String(clientHmrVersion)
    },

    getServerComponentsHmrRefreshHash() {
      // Only a change subscription advances the refresh version, so reloads
      // and config invalidations leave cache keys stable until a real edit.
      return `${sessionId}-${serverComponentsHmrRefreshVersion}`
    },

    sendToLegacyClients(action) {
      const payload = JSON.stringify(action)

      // Clients with a request ID are inferred App Router clients. If Cache
      // Components is not enabled, we consider those legacy clients. Pages
      // Router clients are also considered legacy clients. TODO: Maybe mark
      // clients as App Router / Pages Router clients explicitly, instead of
      // inferring it from the presence of a request ID.

      if (!nextConfig.cacheComponents) {
        for (const client of clientsByHtmlRequestId.values()) {
          client.send(payload)
        }
      }

      for (const client of clientsWithoutHtmlRequestId) {
        client.send(payload)
      }
    },

    setCacheStatus(status: ServerCacheStatus, htmlRequestId: string): void {
      // Legacy clients don't have Cache Components.
      const client = clientsByHtmlRequestId.get(htmlRequestId)
      if (client !== undefined) {
        sendToClient(client, {
          type: HMR_MESSAGE_SENT_TO_BROWSER.CACHE_INDICATOR,
          state: status,
        })
      } else {
        // If the client is not connected, store the status so that we can send it
        // when the client connects.
        cacheStatusesByHtmlRequestId.set(htmlRequestId, status)
      }
    },

    setReactDebugChannel(debugChannel, htmlRequestId, requestId) {
      const client = clientsByHtmlRequestId.get(htmlRequestId)

      if (htmlRequestId === requestId) {
        // The debug channel is for the HTML request.
        if (client) {
          // If the client is connected, we can connect the debug channel for
          // the HTML request immediately.
          connectReactDebugChannel(
            htmlRequestId,
            debugChannel,
            sendToClient.bind(null, client)
          )
        } else {
          // Otherwise, we'll do that when the client connects and just store
          // the debug channel.
          setReactDebugChannelForHtmlRequest(htmlRequestId, debugChannel)
        }
      } else if (client) {
        // The debug channel is for a subsequent request (e.g. client-side
        // navigation for server function call). If the client is not connected
        // anymore, we don't need to connect the debug channel.
        connectReactDebugChannel(
          requestId,
          debugChannel,
          sendToClient.bind(null, client)
        )
      }
    },

    sendErrorsToBrowser(errorsRscStream, htmlRequestId) {
      const client = clientsByHtmlRequestId.get(htmlRequestId)

      if (client) {
        // If the client is connected, we can send the errors immediately.
        sendSerializedErrorsToClient(
          errorsRscStream,
          sendToClient.bind(null, client)
        )
      } else {
        // Otherwise, store the errors stream so that we can send it when the
        // client connects.
        setErrorsRscStreamForHtmlRequest(htmlRequestId, errorsRscStream)
      }
    },

    setHmrServerError(_error) {
      // Not implemented yet.
    },
    clearHmrServerError() {
      // Not implemented yet.
    },
    async start() {},
    async getCompilationErrors(page) {
      const appEntryKey = getEntryKey('app', 'server', page)
      const pagesEntryKey = getEntryKey('pages', 'server', page)

      const topLevelIssues = currentTopLevelIssues.values()

      const thisEntryIssues =
        currentEntryIssues.get(appEntryKey) ??
        currentEntryIssues.get(pagesEntryKey)

      if (thisEntryIssues !== undefined && thisEntryIssues.size > 0) {
        // If there is an error related to the requesting page we display it instead of the first error
        return [...topLevelIssues, ...thisEntryIssues.values()]
          .map((issue) => {
            const formattedIssue = formatIssue(issue)
            if (issue.severity === 'warning') {
              printNonFatalIssue(issue)
              return null
            } else if (isWellKnownError(issue)) {
              Log.error(formattedIssue)
            }

            return new Error(formattedIssue)
          })
          .filter((error) => error !== null)
      }

      // Otherwise, return all errors across pages
      return getAllCompilationErrors(true)
    },
    async invalidate({ reloadAfterInvalidation }) {
      if (reloadAfterInvalidation) {
        await serverHmr?.reset()

        for (const [key, entrypoint] of currentWrittenEntrypoints) {
          clearRequireCache(key, entrypoint, { force: true })
        }

        await clearAllModuleContexts()
        // Not `notifyServerComponentChanges`: an invalidation must announce even
        // while errors stand, since it is what drops the stale graph.
        this.send({
          type: HMR_MESSAGE_SENT_TO_BROWSER.SERVER_COMPONENT_CHANGES,
        })
      }
    },
    async buildFallbackError() {
      // Not implemented yet.
    },
    async ensurePage({
      page: inputPage,
      // Unused parameters
      // clientOnly,
      appPaths,
      definition,
      isApp,
      url: requestUrl,
      subscribeToChanges = true,
    }) {
      if (
        !definition &&
        [
          '/middleware',
          '/src/middleware',
          '/proxy',
          '/src/proxy',
          '/instrumentation',
          '/src/instrumentation',
        ].includes(inputPage)
      ) {
        await currentEntriesHandling
        return
      }

      return hotReloaderSpan
        .traceChild('ensure-page', {
          inputPage,
        })
        .traceAsyncFn(async () => {
          if (BLOCKED_PAGES.includes(inputPage) && inputPage !== '/_error') {
            return
          }

          // findPageComponents passes appPaths but not isApp for an App page.
          // Its key, such as `/page`, can also be a Pages URL, so treat
          // appPaths as the hint. Read it before the loop reassigns appPaths.
          const isAppHint = isApp ?? (appPaths ? true : undefined)
          // A route update during a compile restarts it with the new routes,
          // and errors from the outdated attempt are dropped. After
          // MAX_ENSURE_PAGE_ATTEMPTS updates in a row, for example while a
          // tool keeps rewriting files, the last attempt counts as is.
          let attempt = 0
          let warned = false
          // Whether an attempt's result stands: the routes didn't change
          // during it, or there are no retries left.
          const isSettled = (generation: number, canRetry: boolean) => {
            if (generation === routeGeneration) return true
            if (canRetry) return false
            if (!warned) {
              warned = true
              Log.warn(
                `Routes changed ${MAX_ENSURE_PAGE_ATTEMPTS} times while preparing ${inputPage}; using the last compilation.`
              )
            }
            return true
          }
          for (;;) {
            await currentEntriesHandling

            if (closed) throw new Error('The development server has closed')
            const generation = routeGeneration
            const canRetry = ++attempt < MAX_ENSURE_PAGE_ATTEMPTS
            const appHint = definition
              ? isAppRouteKind(definition.kind)
              : isAppHint
            const routeDef: RouteIdentity | undefined = routeSnapshot
              ? definition
                ? lookupTurbopackRouteByPathname(
                    routeSnapshot,
                    definition.pathname,
                    appHint
                  )
                : lookupTurbopackRoute(routeSnapshot, inputPage, isAppHint)
              : undefined
            if (!routeDef && inputPage !== '/_error') {
              throw new PageNotFoundError(`route not found ${inputPage}`)
            }
            const canonicalPage = routeDef?.page ?? '/_error'
            // Always take participating paths from the current native snapshot;
            // a caller may hold a hint from before an add, delete, or rename.
            appPaths =
              routeDef && isAppPageRouteDefinition(routeDef)
                ? routeDef.appPaths
                : undefined

            // Check if this is a deferred entry and wait for non-deferred entries first
            if (hasDeferredEntriesConfig) {
              const isDeferred = isDeferredEntry(
                canonicalPage,
                deferredEntriesConfig
              )
              if (isDeferred) {
                await processDeferredEntry()
              } else {
                // Track non-deferred entry as building
                nonDeferredBuildingEntries.add(canonicalPage)
              }
            }

            if (!isSettled(generation, canRetry)) {
              nonDeferredBuildingEntries.delete(canonicalPage)
              continue
            }
            let page = canonicalPage
            if (appPaths) {
              const normalizedPage = normalizeAppPath(page)

              // filter out paths that are not exact matches (e.g. catchall)
              const matchingAppPaths = appPaths.filter(
                (path) => normalizeAppPath(path) === normalizedPage
              )

              // the last item in the array is the root page, if there are parallel routes
              page = matchingAppPaths[matchingAppPaths.length - 1]
            }

            const pathname = routeDef?.pathname ?? inputPage

            if (page === '/_error') {
              const finishBuilding = startBuilding(pathname, requestUrl, false)
              let succeeded = false
              try {
                await handlePagesErrorRoute({
                  currentEntryIssues,
                  entrypoints: currentEntrypoints,
                  manifestLoader,
                  devRewrites: opts.fsChecker.rewrites,
                  productionRewrites: undefined,
                  logErrors: true,
                  hooks: {
                    subscribeToChanges: subscribeToClientChanges,
                    handleWrittenEndpoint: (id, result, forceDeleteCache) => {
                      trackWrittenEndpoint(id, result)
                      return clearRequireCache(id, result.value, {
                        force: forceDeleteCache,
                      })
                    },
                  },
                })
                succeeded = true
              } catch (error) {
                if (isSettled(generation, canRetry)) throw error
              } finally {
                finishBuilding(succeeded)
                nonDeferredBuildingEntries.delete(canonicalPage)
              }
              if (!isSettled(generation, canRetry)) continue
              return
            }

            // Only /_error can be missing from the snapshot, and it returned
            // above.
            if (!routeDef || !routeSnapshot) {
              throw new PageNotFoundError(`route not found ${inputPage}`)
            }
            const isInsideAppDir = isAppRouteKind(routeDef.kind)
            const compilerPage = routeSnapshot.appRouteKeys.get(page) ?? page
            const route = isInsideAppDir
              ? currentEntrypoints.app.get(compilerPage)
              : currentEntrypoints.page.get(page)

            if (!route) {
              // Root conventions are prepared by the entrypoint subscription.
              if (page === '/middleware') return
              if (page === '/src/middleware') return
              if (page === '/proxy') return
              if (page === '/src/proxy') return
              if (page === '/instrumentation') return
              if (page === '/src/instrumentation') return

              throw new PageNotFoundError(`route not found ${page}`)
            }

            // We don't throw on ensureOpts.isApp === true for page-api
            // since this can happen when app pages make
            // api requests to page API routes.
            if (isApp && route.type === 'page') {
              throw new Error(
                `mis-matched route type: isApp && page for ${page}`
              )
            }

            const finishBuilding = startBuilding(pathname, requestUrl, false)
            // Set by `handleWrittenEndpoint` below, so the pull is gated on the
            // same predicate as the require-cache handling rather than a second,
            // coarser reading of `route.type`.
            let shouldPullServerHmr = false
            let serverHmrEntryPaths: string[] = []
            let succeeded = false
            try {
              await handleRouteType({
                dev,
                page,
                entryName: isInsideAppDir ? compilerPage : page,
                pathname,
                route,
                currentEntryIssues,
                entrypoints: currentEntrypoints,
                manifestLoader,
                readyIds,
                devRewrites: opts.fsChecker.rewrites,
                productionRewrites: undefined,
                logErrors: true,

                hooks: {
                  // Pass a no-o subscribeToChanges to skip wiring HMR subscriptions for
                  // one-shot compilations (e.g. compile_route MCP tool).
                  subscribeToChanges: subscribeToChanges
                    ? subscribeToClientChanges
                    : ((async () => {}) as StartChangeSubscription),
                  subscribeToClientHmrChanges: subscribeToChanges
                    ? subscribeToClientHmrChanges
                    : undefined,
                  handleServerComponentChanges,
                  handleWrittenEndpoint: (id, result, forceDeleteCache) => {
                    trackWrittenEndpoint(id, result)
                    shouldPullServerHmr ||= participatesInServerHmr(
                      id,
                      result.value
                    )
                    if (result.value.serverHmrEntryPaths.length > 0) {
                      serverHmrEntryPaths = result.value.serverHmrEntryPaths
                    }
                    return clearRequireCache(id, result.value, {
                      force: forceDeleteCache,
                    })
                  },
                },
              })

              // The only server HMR pull, driven by the request being built — which
              // is what makes evaluating a changed module lazy.
              if (shouldPullServerHmr && serverHmrEntryPaths.length > 0) {
                await serverHmr?.apply(serverHmrEntryPaths)
              }
              succeeded = true
            } catch (error) {
              if (isSettled(generation, canRetry)) throw error
            } finally {
              finishBuilding(succeeded)
              // Remove non-deferred entry from building set
              if (hasDeferredEntriesConfig) {
                nonDeferredBuildingEntries.delete(canonicalPage)
              }
            }
            if (isSettled(generation, canRetry)) return
          }
        })
    },
    async hasPage(pathname) {
      await currentEntriesHandling
      return (
        !closed && !!routeSnapshot && hasTurbopackPage(routeSnapshot, pathname)
      )
    },
    close() {
      closed = true
      currentEntriesHandlingResolve?.()
      currentEntriesHandlingResolve = undefined
      // Report MCP telemetry if MCP server is enabled
      recordMcpTelemetry(opts.telemetry)

      clearTimeout(pendingServerComponentChangesTimeout)
      pendingServerComponentChangesTimeout = undefined
      pendingServerComponentChanges = false

      for (const wsClient of [
        ...clientsWithoutHtmlRequestId,
        ...clientsByHtmlRequestId.values(),
      ]) {
        // it's okay to not cleanly close these websocket connections, this is dev
        wsClient.terminate()
      }
      clientsWithoutHtmlRequestId.clear()
      clientsByHtmlRequestId.clear()
      runtimeErrorStates?.clear()
    },
  }

  handleEntrypointsSubscription()
    .catch((err) => {
      console.error(err)
      process.exit(1)
    })
    .finally(() => {
      closed = true
      currentEntriesHandlingResolve?.()
      currentEntriesHandlingResolve = undefined
    })

  // Write empty manifests
  await currentEntriesHandling
  await manifestLoader.writeManifests({
    devRewrites: opts.fsChecker.rewrites,
    productionRewrites: undefined,
    entrypoints: currentEntrypoints,
  })

  async function handleProjectUpdates() {
    const BUILDING_MESSAGE_DEFER_MS = 100
    for await (const updateMessage of project.updateInfoSubscribe(30)) {
      switch (updateMessage.updateType) {
        case 'start': {
          updateInProgress = true
          // The update's end announces any pending changes.
          clearTimeout(pendingServerComponentChangesTimeout)
          pendingServerComponentChangesTimeout = undefined
          pendingBuilding.schedule(BUILDING_MESSAGE_DEFER_MS, () => {
            hotReloader.send({ type: HMR_MESSAGE_SENT_TO_BROWSER.BUILDING })
          })
          // Mark that HMR has started and we need to call the callback after it settles
          // This ensures onBeforeDeferredEntries will be called again during HMR
          if (hasDeferredEntriesConfig) {
            hmrPendingDeferredCallback = true
            onBeforeDeferredEntriesCalled = false
            onBeforeDeferredEntriesPromise = null
          }
          break
        }
        case 'end': {
          updateInProgress = false
          pendingBuilding.cancel()
          flushServerComponentChanges()
          sendEnqueuedMessages()

          function addToErrorsMap(
            errorsMap: Map<string, CompilationError>,
            issueMap: IssuesMap
          ) {
            for (const [key, issue] of issueMap) {
              if (issue.severity === 'warning') continue
              if (errorsMap.has(key)) continue

              const message = formatIssue(issue)

              errorsMap.set(key, {
                message,
                details: issue.detail
                  ? renderStyledStringToErrorAnsi(issue.detail)
                  : undefined,
              })
            }
          }

          function addErrors(
            errorsMap: Map<string, CompilationError>,
            issues: EntryIssuesMap
          ) {
            for (const issueMap of issues.values()) {
              addToErrorsMap(errorsMap, issueMap)
            }
          }

          const errors = new Map<string, CompilationError>()
          addToErrorsMap(errors, currentTopLevelIssues)
          addErrors(errors, currentEntryIssues)

          for (const client of [
            ...clientsWithoutHtmlRequestId,
            ...clientsByHtmlRequestId.values(),
          ]) {
            const state = clientStates.get(client)
            if (!state) {
              continue
            }

            const clientErrors = new Map(errors)
            addErrors(clientErrors, state.clientIssues)

            sendToClient(client, {
              type: HMR_MESSAGE_SENT_TO_BROWSER.BUILT,
              // Report the current version without advancing it: a completed
              // compilation is not itself an edit, and this hash is not
              // consumed by the Turbopack client.
              hash: String(serverComponentsHmrRefreshVersion),
              errors: [...clientErrors.values()],
              warnings: [],
            })
          }

          if (hmrEventHappened) {
            const time = updateMessage.value.duration
            const timeMessage =
              time > 2000 ? `${Math.round(time / 100) / 10}s` : `${time}ms`
            Log.event(`Compiled in ${timeMessage}`)
            hmrEventHappened = false
          }
          clientHmrEventHappened = false

          // Call onBeforeDeferredEntries after compilation completes during HMR
          // This ensures the callback is invoked even when non-deferred entries change
          // Use debounced function to prevent rapid-fire calls from turbopack updates
          if (hasDeferredEntriesConfig) {
            callOnBeforeDeferredEntriesAfterHMR()
          }
          break
        }
        default:
      }
    }
  }

  handleProjectUpdates().catch((err) => {
    console.error(err)
    process.exit(1)
  })

  if (lazyDynamicImportsSSR) {
    const previousEnsureChunk = globalThis.__turbopack_ensure_chunk__
    // Synchronous when there is nothing to compile, so the runtime can load
    // the chunk without creating a new promise for it.
    const ensureChunk = (chunkPath: string): void | Promise<void> => {
      if (!chunkPath.includes('lazy-compilation-')) return

      const keys = serverAssetMapper.getKeysByAsset(chunkPath)
      if (keys.length === 0) return

      return activateLazyChunk(chunkPath, keys)
    }
    const activateLazyChunk = async (chunkPath: string, keys: EntryKey[]) => {
      if (!(await project.activateLazyChunk(chunkPath))) {
        return
      }

      for (const key of keys) {
        const { page, type } = splitEntryKey(key)
        await hotReloader.ensurePage({
          page,
          clientOnly: false,
          definition: undefined,
        })
        if (type === 'app') {
          clearManifestCache(
            join(
              distDir,
              'server',
              'app',
              page.replace(/%5F/g, '_') +
                '_' +
                CLIENT_REFERENCE_MANIFEST +
                '.js'
            )
          )
          const clientReferenceManifest =
            await loadClientReferenceManifestForPage(distDir, page, 1)
          if (clientReferenceManifest) {
            setManifestsSingleton({
              page,
              clientReferenceManifest,
              serverActionsManifest: loadManifest<ActionManifest>(
                join(distDir, 'server', SERVER_REFERENCE_MANIFEST + '.json'),
                false
              ),
            })
          }
        }
      }
      await subscribeToLazyChanges(chunkPath, keys, 'server')
      deleteCache([join(distDir, chunkPath)])
    }

    globalThis.__turbopack_ensure_chunk__ = ensureChunk
    opts.onDevServerCleanup?.(async () => {
      if (globalThis.__turbopack_ensure_chunk__ === ensureChunk) {
        globalThis.__turbopack_ensure_chunk__ = previousEnsureChunk
      }
    })
  }

  let serverHmr: ReturnType<typeof setupServerHmr> | undefined
  if (serverFastRefresh) {
    serverHmr = setupServerHmr(project, {
      reEvaluateAllModulesExpensive: async () => {
        // Evict every cached server output file from `require.cache`: the
        // server-HMR-managed chunks, and also the route entries (e.g.
        // `server/app/<page>.js`) that reference them. An entry left cached
        // would keep serving the module graph from before the re-evaluation,
        // which later server HMR updates no longer reach.
        // Trailing `sep` so e.g. `server-other/...` doesn't match.
        const serverDir = join(distDir, 'server') + sep
        const serverPaths = Object.keys(require.cache).filter((p) =>
          p.startsWith(serverDir)
        )
        deleteCache(serverPaths)

        // Clear Turbopack's runtime caches
        if (typeof __next__clear_chunk_cache__ === 'function') {
          __next__clear_chunk_cache__()
        }

        // Reset the server HMR handler registry. All server runtime chunks are
        // cleared from require.cache above; when they're next required they'll
        // re-register into this Map and reinstall the routing dispatcher.
        globalThis.__turbopack_server_hmr_handlers__ = new Map()

        // Clear all edge contexts
        await clearAllModuleContexts()

        resetFetch()

        // This thread gave up on repairing its module graph in place. The
        // validation worker cannot repair its own either, so it is dropped and
        // the next validation loads the build output afresh.
        dropDevValidationWorker()
      },
      onApplied: (chunkPaths: string[]) => {
        // Clear the evalManifest() shared cache for each updated chunk so the
        // next RSC render picks up the HMR-applied module changes. Unlike
        // a full restart, this does NOT clear require.cache — the HMR-applied
        // modules in the module cache must persist for dep preservation.
        const manifestPaths = chunkPaths.map((chunkPath) =>
          join(distDir, chunkPath)
        )

        for (const manifestPath of manifestPaths) {
          clearManifestCache(manifestPath)
        }

        // This path clears the manifest cache without going through
        // `deleteCache`, so `onCacheInvalidation` does not report it to the
        // validation worker. Report it here instead.
        mirrorModuleStateToDevValidationWorker({
          type: 'invalidate',
          filePaths: manifestPaths,
          evictModules: false,
        })
      },
    })
  }

  return hotReloader
}
