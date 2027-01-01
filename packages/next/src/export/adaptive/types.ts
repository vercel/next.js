import type { NextConfigComplete } from '../../server/config-shared'
import type {
  ExportPagesResult,
  ExportPathEntry,
  WorkerRenderOptsPartial,
} from '../types'
import type { StaticGenerationPhase } from '../static-generation-profile'

/** Shared across all pages and phases of one export run. */
export type AdaptiveSessionInput = {
  buildId: string
  deploymentId: string
  clientAssetToken: string
  dir: string
  distDir: string
  outDir: string
  pagesDataDir: string
  renderOpts: WorkerRenderOptsPartial
  nextConfig: NextConfigComplete
  buildExport: boolean
  debugOutput?: boolean
  /** The parent disables profiling for all workers if profile cleanup fails. */
  profileStaticGeneration: boolean
}

export type AdaptiveTaskInput = {
  id: number
  exportPath: ExportPathEntry
  renderResumeDataCache?: string
  /** Render this page alone, with nothing else in flight on the worker. */
  isolate?: boolean
  /** Why this page was sent to this worker (for profiling). */
  placement?: string
  /** Set by the worker from the step's phase. */
  phase?: StaticGenerationPhase
}

export type AdaptiveStepInput = {
  sessionId: string
  /** Scheduler slot; the worker pool keeps stateful calls on this slot. */
  slot: number
  phase: StaticGenerationPhase
  /** Sent until the worker confirms it has the session. */
  session?: AdaptiveSessionInput
  submit: AdaptiveTaskInput[]
  /**
   * `capacity`: return once the worker could take more pages.
   * `drained`: return once the worker has nothing in flight.
   * Either way the step returns after at most `MAX_STEP_WAIT_MS`.
   */
  wait: 'capacity' | 'drained'
  limits: {
    /** Upper bound for pages in flight on this worker. */
    maxConcurrency: number | undefined
    /** RSS budget for this worker, from the machine-wide budget. */
    rssLimit: number | undefined
  }
  /**
   * The build failed: drop the pages this worker has not started yet and
   * return right away. Pages already rendering can't be stopped.
   */
  cancel?: boolean
}

export type AdaptiveWorkerStatus = {
  running: number
  queued: number
  /** Pages the worker would accept right now. */
  capacity: number
  saturated: boolean
  /** Allocated memory: JS heap plus external (buffer) memory. */
  rss: number
  /** Resident set size. */
  rawRss: number
  memoryUsage: number
}

export type AdaptiveWorkerMemory = {
  workerId: string
  allocated: number
  rss: number
}

export type AdaptiveStepResult = {
  workerId: string
  /** The worker has no state for this session; resend with `session`. */
  needsSession?: boolean
  results: Array<{ id: number } & ExportPagesResult[number]>
  /** Submitted pages the worker did not accept. */
  refused: number[]
  status: AdaptiveWorkerStatus
}
