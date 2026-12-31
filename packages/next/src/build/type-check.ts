import os from 'node:os'

import type { NextConfigComplete } from '../server/config-shared'
import type { Telemetry } from '../telemetry/storage'
import type { Span } from '../trace'

import * as Log from './output/log'
import { Worker } from '../lib/worker/index'
import createSpinner from './spinner'
import { eventTypeCheckCompleted } from '../telemetry/events'
import { hrtimeDurationToString } from './duration-to-string'
import { getBuildDistDir } from '../export/utils'

/**
 * TypeScript setup and type checking run in a worker so the compiler's memory
 * can be released before the rest of the build continues.
 *
 * Since it is impossible to pass a function from main thread to a worker,
 * instead of running "next/lib/typescript/runTypeCheck" in a worker,
 * we will run entire "next/lib/verify-typescript-setup" in a worker instead.
 */
function verifyAndRunTypeScript(
  dir: string,
  distDir: string,
  strictRouteTypes: boolean,
  shouldRunTypeCheck: boolean,
  tsconfigPath: string | undefined,
  typedRoutes: boolean,
  disableStaticImages: boolean,
  cacheDir: string | undefined,
  enableWorkerThreads: boolean | undefined,
  hasAppDir: boolean,
  hasPagesDir: boolean,
  appDir: string | undefined,
  pagesDir: string | undefined,
  debugBuildPaths: { app: string[]; pages: string[] } | undefined,
  useTypeScriptCli: boolean,
  onCliStart?: () => void,
  onFirstCliOutput?: () => void
) {
  let impl: typeof import('../lib/verify-typescript-setup').verifyAndRunTypeScript
  let typeCheckWorker:
    | (Worker & {
        verifyAndRunTypeScriptInWorker: typeof impl
      })
    | undefined
  if (shouldRunTypeCheck && !useTypeScriptCli) {
    typeCheckWorker = new Worker(
      require.resolve('../lib/verify-typescript-setup'),
      {
        workerName: 'Next.js type check worker',
        exposedMethods: ['verifyAndRunTypeScriptInWorker'],
        maxWorkers: 1,
        enableWorkerThreads,
        maxRetries: 0,
      }
    ) as typeof typeCheckWorker
    impl = typeCheckWorker!.verifyAndRunTypeScriptInWorker
  } else {
    // No worker: either we are not type-checking (just writing setup files), or
    // the CLI checker runs `tsc` in-process. Avoid the worker overhead.
    impl = (
      require('../lib/verify-typescript-setup') as typeof import('../lib/verify-typescript-setup')
    ).verifyAndRunTypeScript
  }

  return impl({
    dir,
    distDir,
    strictRouteTypes,
    shouldRunTypeCheck,
    tsconfigPath,
    typedRoutes,
    disableStaticImages,
    cacheDir,
    hasAppDir,
    hasPagesDir,
    appDir,
    pagesDir,
    debugBuildPaths,
    useTypeScriptCli,
    onCliStart,
    onFirstCliOutput,
  })
    .then(async (result) => {
      await typeCheckWorker?.shutdown()
      return result
    })
    .catch(() => {
      // The error is already logged (in the worker for the API checker, or
      // directly for the in-process CLI checker); we simply exit to avoid
      // reporting the same failure a second time.
      process.exit(1)
    })
}

/** Rough memory use of a static worker while it collects page data. */
const STATIC_WORKER_MEMORY_ESTIMATE = 128 * 1024 * 1024

/**
 * Whether there is enough memory to run static workers while `tsc` is still
 * running. Only meaningful after Turbopack compiled in this process.
 *
 * How much memory `tsc` needs isn't known upfront. It reads the same sources as
 * Turbopack, so the peak memory of this process is used as the estimate.
 */
export function hasMemoryForStaticWorkersDuringTypeCheck(
  numberOfWorkers: number
): boolean {
  // Not available in all supported Node.js versions. `freemem()` can be a lot
  // lower on macOS, which only means that the build waits for `tsc`.
  const availableMemory = process.availableMemory?.() ?? os.freemem()
  // `maxRSS` is in kilobytes.
  const typeCheckEstimate = process.resourceUsage().maxRSS * 1024
  return (
    availableMemory >=
    typeCheckEstimate + numberOfWorkers * STATIC_WORKER_MEMORY_ESTIMATE
  )
}

export async function startTypeChecking({
  cacheDir,
  config,
  dir,
  nextBuildSpan,
  pagesDir,
  telemetry,
  appDir,
  debugBuildPaths,
  onCliStart,
}: {
  cacheDir: string
  config: NextConfigComplete
  dir: string
  nextBuildSpan: Span
  pagesDir?: string
  telemetry: Telemetry
  appDir?: string
  debugBuildPaths: { app: string[]; pages: string[] } | undefined
  /** Called when only the TypeScript CLI process is left to wait for. */
  onCliStart?: () => void
}) {
  const ignoreTypeScriptErrors = Boolean(config.typescript.ignoreBuildErrors)
  const useTypeScriptCli = Boolean(config.experimental.useTypeScriptCli)

  if (ignoreTypeScriptErrors) {
    Log.info('Skipping validation of types')
  }

  let typeCheckingSpinnerPrefixText: string | undefined
  let typeCheckingSpinner: ReturnType<typeof createSpinner> | undefined

  if (!ignoreTypeScriptErrors) {
    typeCheckingSpinnerPrefixText = 'Running TypeScript'
  }

  if (typeCheckingSpinnerPrefixText) {
    typeCheckingSpinner = createSpinner(typeCheckingSpinnerPrefixText)
  }

  const typeCheckAndLintStart = process.hrtime()

  const [verifyResult, typeCheckEnd] = await nextBuildSpan
    .traceChild('run-typescript')
    .traceAsyncFn(() =>
      verifyAndRunTypeScript(
        dir,
        getBuildDistDir(config),
        Boolean(config.experimental.strictRouteTypes),
        !ignoreTypeScriptErrors,
        config.typescript.tsconfigPath,
        Boolean(config.typedRoutes),
        config.images.disableStaticImages,
        cacheDir,
        config.experimental.workerThreads,
        !!appDir,
        !!pagesDir,
        appDir,
        pagesDir,
        debugBuildPaths,
        useTypeScriptCli,
        useTypeScriptCli ? onCliStart : undefined,
        // Stop the spinner before as soon as the subprocess reports output.
        useTypeScriptCli && typeCheckingSpinner
          ? () => typeCheckingSpinner.stop()
          : undefined
      ).then((resolved) => {
        const checkEnd = process.hrtime(typeCheckAndLintStart)
        return [resolved, checkEnd] as const
      })
    )

  if (typeCheckingSpinner) {
    typeCheckingSpinner.stop()
  }

  createSpinner(
    `Finished TypeScript${ignoreTypeScriptErrors ? ' config validation' : ''} in ${hrtimeDurationToString(typeCheckEnd)}`
  )?.stopAndPersist()

  if (!ignoreTypeScriptErrors && verifyResult) {
    telemetry.record(
      eventTypeCheckCompleted({
        durationInSeconds: typeCheckEnd[0],
        typescriptVersion: verifyResult.version,
        inputFilesCount: verifyResult.result?.inputFilesCount,
        totalFilesCount: verifyResult.result?.totalFilesCount,
        incremental: verifyResult.result?.incremental,
        typeCheckMode: verifyResult.typeCheckMode,
      })
    )
  }
}
