import type { NextConfigComplete } from '../../server/config-shared'
import type { __ApiPreviewProps } from '../../server/api-utils'

import { setGlobal } from '../../trace'
import * as Log from '../output/log'
import * as path from 'node:path'
import loadConfig from '../../server/config'
import { PHASE_ANALYZE } from '../../shared/lib/constants'
import { turbopackAnalyze, type AnalyzeContext } from '../turbopack-analyze'
import { durationToString } from '../duration-to-string'
import { Lockfile } from '../lockfile'
import { installBindings } from '../swc/install-bindings'
import { cpSync, mkdirSync, rmSync } from 'node:fs'
import {
  readAnalyzeRoutes,
  writeAnalyzeSnapshot,
  snapshotNameSchema,
  type SnapshotMetadata,
} from './snapshot'
import http from 'node:http'

// @ts-expect-error types are in @types/serve-handler
import serveHandler from 'next/dist/compiled/serve-handler'
import { Telemetry } from '../../telemetry/storage'
import { eventAnalyzeCompleted } from '../../telemetry/events/build'
import { traceGlobals } from '../../trace/shared'
import { Bundler } from '../../lib/bundler'

export type AnalyzeOptions = {
  dir: string
  reactProductionProfiling?: boolean
  noMangling?: boolean
  appDirOnly?: boolean
  output?: boolean
  port?: number
  /** Reusing an explicit name replaces its retained snapshot. */
  snapshot?: string
}

export default async function analyze({
  dir,
  reactProductionProfiling = false,
  noMangling = false,
  appDirOnly = false,
  output = false,
  port = 4000,
  snapshot,
}: AnalyzeOptions): Promise<SnapshotMetadata> {
  if (snapshot !== undefined) snapshotNameSchema.parse(snapshot)
  let lockfile: Lockfile | undefined
  try {
    // analyze is Turbopack-only. Mirror what parseBundlerArgs does for build/dev
    // so every process.env.TURBOPACK consumer in this run agrees with the bundler choice.
    process.env.TURBOPACK ??= '1'
    const config: NextConfigComplete = await loadConfig(PHASE_ANALYZE, dir, {
      silent: false,
      reactProductionProfiling,
      bundler: Bundler.Turbopack,
    })

    process.env.NEXT_DEPLOYMENT_ID = config.deploymentId || ''

    const distDir = path.join(dir, config.distDir)
    const telemetry = new Telemetry({ projectDir: dir, distDir })
    setGlobal('phase', PHASE_ANALYZE)
    setGlobal('distDir', distDir)
    setGlobal('telemetry', telemetry)

    // Native locks require synchronous access to bindings. Like next build,
    // install them before acquiring the lock, but still lock before writes.
    await installBindings(config.experimental?.useWasmBinary)

    // Lock the directory while capture reads/writes it. Static serving and
    // saved-data replay do not need to hold the capture lock.
    mkdirSync(distDir, { recursive: true })
    lockfile = await Lockfile.acquireWithRetriesOrExit(
      path.join(distDir, 'lock'),
      'next analyze'
    )
    Log.info('Analyzing a production build...')

    const analyzeContext: AnalyzeContext = {
      config,
      dir,
      distDir,
      noMangling,
      appDirOnly,
    }

    // Start a fresh live dataset so removed routes cannot leak into a replacement.
    rmSync(path.join(distDir, 'diagnostics/analyze/data'), {
      recursive: true,
      force: true,
      maxRetries: 3,
    })
    const { duration: analyzeDuration, shutdownPromise } =
      await turbopackAnalyze(analyzeContext)

    const durationString = durationToString(analyzeDuration)
    const analyzeDir = path.join(distDir, 'diagnostics/analyze')

    await shutdownPromise

    cpSync(path.join(__dirname, '../../bundle-analyzer'), analyzeDir, {
      recursive: true,
    })
    mkdirSync(path.join(analyzeDir, 'data'), { recursive: true })
    const routes = readAnalyzeRoutes(path.join(analyzeDir, 'data'))

    // Capture this build alongside any prior builds so the analyzer UI can
    // offer it as a comparison baseline in the future.
    const metadata = writeAnalyzeSnapshot({
      projectDir: dir,
      analyzeDir,
      routes,
      appDirOnly,
      noMangling,
      snapshot,
    })

    let logMessage = `Analyze completed in ${durationString}.`
    if (output) {
      logMessage += ` Results written to ${analyzeDir}.\nTo explore the analyze results interactively, run \`next analyze\` without \`--output\`.`
    }
    Log.event(logMessage)

    telemetry.record(
      eventAnalyzeCompleted(output ? 'output' : 'server', {
        success: true,
        durationInSeconds: Math.round(analyzeDuration),
        totalPageCount: routes.length,
      })
    )

    if (!output) {
      await startServer(analyzeDir, port)
    }
    return metadata
  } catch (e) {
    const telemetry = traceGlobals.get('telemetry') as Telemetry | undefined
    if (telemetry) {
      telemetry.record(
        eventAnalyzeCompleted(output ? 'output' : 'server', {
          success: false,
        })
      )
    }

    throw e
  } finally {
    await lockfile?.unlock()
  }
}

function startServer(dir: string, port: number): Promise<void> {
  const server = http.createServer((req, res) => {
    return serveHandler(req, res, {
      public: dir,
    })
  })

  return new Promise((resolve, reject) => {
    function onError(err: Error) {
      server.close(() => {
        reject(err)
      })
    }

    server.on('error', onError)

    server.listen(port, 'localhost', () => {
      const address = server.address()
      if (address == null) {
        reject(new Error('Unable to get server address'))
        return
      }

      // No longer needed after startup
      server.removeListener('error', onError)

      let addressString
      if (typeof address === 'string') {
        addressString = address
      } else if (
        address.family === 'IPv6' &&
        (address.address === '::' || address.address === '::1')
      ) {
        addressString = `localhost:${address.port}`
      } else if (address.family === 'IPv6') {
        addressString = `[${address.address}]:${address.port}`
      } else {
        addressString = `${address.address}:${address.port}`
      }

      Log.info(`Bundle analyzer available at http://${addressString}`)
      resolve()
    })
  })
}
