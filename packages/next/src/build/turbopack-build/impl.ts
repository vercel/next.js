import path from 'path'
import { validateTurboNextConfig } from '../../lib/turbopack-warning'
import { seedTurbopackCacheIfNeeded } from '../../lib/turbopack-cache-seed'
import { NextBuildContext } from '../build-context'
import { createDefineEnv, getBindingsSync } from '../swc'
import {
  handleRouteType,
  rawEntrypointsToEntrypoints,
} from '../handle-entrypoints'
import { TurbopackManifestLoader } from '../../shared/lib/turbopack/manifest-loader'
import { promises as fs } from 'fs'
import { PHASE_PRODUCTION_BUILD } from '../../shared/lib/constants'
import type { Telemetry } from '../../telemetry/storage'
import { eventBuildFeatureUsageFromTurbopack } from '../../telemetry/events/build'
import { isCI } from '../../server/ci-info'
import { backgroundLogCompilationEvents } from '../../shared/lib/turbopack/compilation-events'
import { getSupportedBrowsers } from '../get-supported-browsers'
import { printBuildErrors } from '../print-build-errors'
import { getTurbopackProjectPath } from '../../lib/turbopack-root'
import type {
  Project,
  ProjectOptions,
  RawEntrypoints,
  TurboEngineOptions,
  TurbopackProjectCallbacks,
  TurbopackResult,
} from '../swc/types'
import { getStrictRouteMatchingDefaultWarning } from '../../server/lib/router-utils/strict-route-matching-config'

/** The parts of a Turbopack project that `next build` uses. */
export type TurbopackBuildProject = Pick<
  Project,
  'writeAllEntrypointsToDisk' | 'featureUsage' | 'writeAnalyzeData' | 'shutdown'
>

/**
 * Hosts the Turbopack project in another process
 * (`experimental.turbopackBuildWorker`). That process also logs and traces
 * the project's compilation events.
 */
export interface TurbopackBuildProjectHost {
  createProject(
    options: ProjectOptions,
    turboEngineOptions: TurboEngineOptions,
    callbacks: TurbopackProjectCallbacks | undefined
  ): Promise<TurbopackResult<TurbopackBuildProject>>
}

export async function turbopackBuild(
  telemetry: Telemetry,
  projectHost: TurbopackBuildProjectHost | undefined
): Promise<{
  duration: number
  buildTraceContext: undefined
  shutdownPromise: Promise<void>
  warnings: string[]
}> {
  await validateTurboNextConfig({
    dir: NextBuildContext.dir!,
    configPhase: PHASE_PRODUCTION_BUILD,
  })

  const config = NextBuildContext.config!
  const dir = NextBuildContext.dir!
  const distDir = NextBuildContext.distDir!
  const buildId = NextBuildContext.buildId!
  const encryptionKey = NextBuildContext.encryptionKey!
  const previewProps = NextBuildContext.previewProps!
  const hasRewrites = NextBuildContext.hasRewrites!
  const rewrites = NextBuildContext.rewrites!
  const noMangling = NextBuildContext.noMangling!
  const currentNodeJsVersion = process.versions.node

  const startTime = process.hrtime()
  const bindings = getBindingsSync() // our caller should have already loaded these

  if (bindings.isWasm) {
    throw new Error(
      `Turbopack is not supported on this platform (${process.platform}/${process.arch}) because native bindings are not available. ` +
        `Only WebAssembly (WASM) bindings were loaded, and Turbopack requires native bindings.\n\n` +
        `To build on this platform, use Webpack instead:\n` +
        `  next build --webpack\n\n` +
        `For more information, see: https://nextjs.org/docs/app/api-reference/turbopack#supported-platforms`
    )
  }

  const dev = false

  const supportedBrowsers = getSupportedBrowsers(dir, dev)

  const hasDeferredEntries =
    (config.experimental.deferredEntries?.length ?? 0) > 0

  const persistentCaching =
    config.experimental?.turbopackFileSystemCacheForBuild || false
  const rootPath = config.turbopack?.root || config.outputFileTracingRoot || dir

  // Shared options for createProject calls
  const sharedProjectOptions: Omit<ProjectOptions, 'debugBuildPaths'> = {
    rootPath,
    projectPath: getTurbopackProjectPath(rootPath, dir),
    distDir,
    nextConfig: config,
    ensureShallowSourceMaps: NextBuildContext.analyze,
    watch: {
      enable: false,
    },
    dev,
    env: process.env as Record<string, string>,
    defineEnv: createDefineEnv({
      isTurbopack: true,
      clientRouterFilters: NextBuildContext.clientRouterFilters!,
      config,
      dev,
      distDir,
      projectPath: dir,
      fetchCacheKeyPrefix: config.experimental.fetchCacheKeyPrefix,
      hasRewrites,
      // Implemented separately in Turbopack, doesn't have to be passed here.
      middlewareMatchers: undefined,
      rewrites,
    }),
    buildId,
    encryptionKey,
    previewProps,
    browserslistQuery: supportedBrowsers.join(', '),
    noMangling,
    writeRoutesHashesManifest:
      !!process.env.NEXT_TURBOPACK_WRITE_ROUTES_HASHES_MANIFEST,
    currentNodeJsVersion,
    isPersistentCachingEnabled: persistentCaching,
    deferredEntries: config.experimental.deferredEntries,
    nextVersion: process.env.__NEXT_VERSION as string,
  }

  if (config.experimental.turbopackSeedCacheFromWorktree) {
    seedTurbopackCacheIfNeeded({
      projectDir: dir,
      distDir,
    })
  }

  const sharedTurboOptions = {
    turbopackMemoryEviction: config.experimental.turbopackMemoryEvictionMode,
    gc: config.experimental.turbopackGcOptions,
    dependencyTracking: persistentCaching || hasDeferredEntries,
    isCi: isCI,
    isShortSession: true,
    skipCompaction: process.env.NEXT_USE_POST_BUILD === '1',
  }

  const sriEnabled = Boolean(config.experimental.sri?.algorithm)

  const projectOptions: ProjectOptions = {
    ...sharedProjectOptions,
    debugBuildPaths: NextBuildContext.debugBuildPaths,
  }
  const onBeforeDeferredEntries = config.experimental.onBeforeDeferredEntries
  const callbacks: TurbopackProjectCallbacks | undefined =
    hasDeferredEntries && onBeforeDeferredEntries
      ? { onBeforeDeferredEntries: async () => onBeforeDeferredEntries() }
      : undefined

  let projectResult: TurbopackResult<TurbopackBuildProject>
  let compilationEvents: Promise<void>
  const shutdownController = new AbortController()
  if (projectHost) {
    projectResult = await projectHost.createProject(
      projectOptions,
      sharedTurboOptions,
      callbacks
    )
    // Logged and traced in the process hosting the project.
    compilationEvents = Promise.resolve()
  } else {
    const localResult = await bindings.turbo.createProject(
      projectOptions,
      sharedTurboOptions,
      callbacks
    )
    projectResult = localResult
    compilationEvents = backgroundLogCompilationEvents(localResult.value, {
      // Compilation events carry their own timestamps, so they hang directly
      // off the build rather than a synthetic grouping span.
      parentSpan: NextBuildContext.nextBuildSpan,
      signal: shutdownController.signal,
    })
  }
  const project = projectResult.value
  const runShutdown = async () => {
    await project.shutdown()
    // Shutdown flushes and closes the compilation event queue, so the
    // subscription ends once final events (e.g. persistence, compaction trace
    // spans) have been delivered. The timeout is only a backstop against a
    // subscription that never closes.
    await Promise.race([
      compilationEvents,
      new Promise((resolve) => setTimeout(resolve, 10_000).unref()),
    ])
    shutdownController.abort()
    await compilationEvents
  }

  try {
    printBuildErrors(projectResult, dev)

    // The `turbopack` marker file and the `package.json` of the distDir are
    // written by Turbopack when creating the project.

    await fs.mkdir(path.join(distDir, 'server'), { recursive: true })
    await fs.mkdir(path.join(distDir, 'static', buildId), {
      recursive: true,
    })

    let appDirOnly = NextBuildContext.appDirOnly!

    const entrypoints = await project.writeAllEntrypointsToDisk(appDirOnly)
    // Defer warnings so the caller can print them after static generation,
    // keeping SSG errors more prominent than compile warnings.
    const { warnings } = printBuildErrors(entrypoints, dev, {
      deferWarnings: true,
      strictRouteMatchingDefaultWarning:
        getStrictRouteMatchingDefaultWarning(config),
    })

    // Skip when telemetry is fully off — featureUsage() isn't free.
    if (telemetry.isEnabled || process.env.NEXT_TELEMETRY_DEBUG) {
      try {
        const featureUsage = await project.featureUsage()
        const events = eventBuildFeatureUsageFromTurbopack(featureUsage)
        if (events.length > 0) {
          telemetry.record(events)
        }
      } catch (err) {
        // Telemetry must never break a build.
        console.warn('Failed to record Turbopack feature telemetry:', err)
      }
    }

    const routes = entrypoints.value.routes
    if (!routes) {
      // This should never ever happen, there should be an error issue, or the bindings call should
      // have thrown.
      throw new Error(`Turbopack build failed`)
    }

    const hasPagesEntries = Array.from(routes.values()).some((route) => {
      if (route.type === 'page' || route.type === 'page-api') {
        return true
      }
      return false
    })
    // If there's no pages entries, then we are in app-dir-only mode
    if (!hasPagesEntries) {
      appDirOnly = true
    }

    const manifestLoader = new TurbopackManifestLoader({
      buildId,
      distDir,
      encryptionKey,
      dev: false,
      sriEnabled,
    })

    const currentEntrypoints = await rawEntrypointsToEntrypoints(
      entrypoints.value as RawEntrypoints
    )

    const promises: Promise<void>[] = []

    if (!appDirOnly) {
      for (const [page, route] of currentEntrypoints.page) {
        promises.push(
          handleRouteType({
            page,
            route,
            manifestLoader,
          })
        )
      }
    }

    for (const [page, route] of currentEntrypoints.app) {
      promises.push(
        handleRouteType({
          page,
          route,
          manifestLoader,
        })
      )
    }

    await Promise.all(promises)

    await Promise.all([
      // Only load pages router manifests if not app-only
      ...(!appDirOnly
        ? [
            manifestLoader.loadBuildManifest('_app'),
            manifestLoader.loadPagesManifest('_app'),
            manifestLoader.loadFontManifest('_app'),
            manifestLoader.loadPagesManifest('_document'),
            manifestLoader.loadClientBuildManifest('_error'),
            manifestLoader.loadBuildManifest('_error'),
            manifestLoader.loadPagesManifest('_error'),
            manifestLoader.loadFontManifest('_error'),
          ]
        : []),
      entrypoints.value.instrumentation &&
        manifestLoader.loadMiddlewareManifest(
          'instrumentation',
          'instrumentation'
        ),
      entrypoints.value.middleware &&
        (await manifestLoader.loadMiddlewareManifest(
          'middleware',
          'middleware'
        )),
    ])

    manifestLoader.writeManifests({
      devRewrites: undefined,
      productionRewrites: rewrites,
      entrypoints: currentEntrypoints,
    })

    if (NextBuildContext.analyze) {
      await project.writeAnalyzeData(appDirOnly)
    }

    const time = process.hrtime(startTime)
    return {
      duration: time[0] + time[1] / 1e9,
      buildTraceContext: undefined,
      shutdownPromise: runShutdown(),
      warnings,
    }
  } catch (err) {
    // Report the error that failed the build, even if shutting down fails
    // too (e.g. because the build worker that failed it is gone).
    await runShutdown().catch(() => {})
    throw err
  }
}
