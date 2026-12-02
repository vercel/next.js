import { cp } from 'node:fs/promises'
import * as path from 'node:path'
import {
  eventAnalyzeCompleted,
  type AnalyzeMode,
} from '../../telemetry/events/build'
import type { Telemetry } from '../../telemetry/storage'
import { readAnalyzeRoutes, writeAnalyzeSnapshot } from './snapshot'

export async function publishAnalyzeSnapshot({
  projectDir,
  distDir,
  appDirOnly,
  noMangling,
  snapshot,
  mode,
  startedAt,
  telemetry,
}: {
  projectDir: string
  distDir: string
  appDirOnly: boolean
  noMangling: boolean
  snapshot?: string
  mode: AnalyzeMode
  startedAt: number
  telemetry: Telemetry
}) {
  const analyzeDir = path.join(distDir, 'diagnostics/analyze')
  await cp(path.join(__dirname, '../../bundle-analyzer'), analyzeDir, {
    recursive: true,
  })

  const routes = readAnalyzeRoutes(path.join(analyzeDir, 'data'))
  const metadata = writeAnalyzeSnapshot({
    projectDir,
    analyzeDir,
    routes,
    appDirOnly,
    noMangling,
    snapshot,
  })

  telemetry.record(
    eventAnalyzeCompleted(mode, {
      success: true,
      // Measure from command work starting through snapshot publication, not UI startup.
      durationInSeconds: Math.floor((Date.now() - startedAt) / 1000),
      totalPageCount: metadata.routeCount,
    })
  )
  return { analyzeDir, metadata }
}
