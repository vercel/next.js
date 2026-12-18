import * as Log from './output/log'
import type { WorkerKillBudget, WorkerKillRecovery } from '../lib/worker'
import { WORKER_OOM_SCORE_ADJ_ENV } from '../lib/worker/oom-score'

/** How often one call may be retried after its static worker was killed. */
export const MAX_KILL_RETRIES_PER_CALL = 3
/** How many static worker kills one build may recover from. */
export const MAX_WORKER_KILL_RECOVERIES = 16

/** A recovery budget for one build, shared by all of its static workers. */
export function createWorkerKillBudget(): WorkerKillBudget {
  return { remaining: MAX_WORKER_KILL_RECOVERIES }
}

/**
 * Calls that are safe to retry on a new worker: they analyze a page or
 * (re)write its output. Adaptive static generation keeps state in the worker
 * and retries its own pages instead.
 */
const REPLAYABLE_METHODS = new Set([
  'hasCustomGetInitialProps',
  'isPageStatic',
  'getDefinedNamedExports',
  'exportPages',
])

/** What a killed static worker was doing, for the warning. */
export function describeKilledWork(methods: string[]): string {
  if (methods.length === 0) return 'starting up or idle'
  return methods.some((method) => method.startsWith('export'))
    ? 'generating static pages'
    : 'collecting page data'
}

/**
 * Worker options that help `next build` survive running out of memory with
 * `experimental.staticGenerationAdaptive`, on Linux with child process
 * workers (`enabled`; elsewhere nothing changes):
 *
 * - Static workers raise their `oom_score_adj` to 1000, which biases the OOM
 *   killer toward them. The build process can hold most of the build's memory
 *   (e.g. Turbopack's, while it persists its cache), so otherwise it's often
 *   the one killed, and the whole build with it. This only helps when the
 *   build process's own `oom_score_adj` is low enough, and not when the
 *   cgroup kills all of its processes together (`memory.oom.group`).
 * - When a worker was killed with SIGKILL from outside the pool, `recover`
 *   runs before its calls are retried. That's often the OOM killer, but
 *   can't be known for sure (see `isExternalWorkerKill`).
 */
export function getStaticWorkerMemoryOptions({
  enabled,
  recover,
  budget,
}: {
  enabled: boolean
  recover: () => Promise<void>
  budget: WorkerKillBudget
}): {
  env: Record<string, string>
  workerKillRecovery: WorkerKillRecovery | undefined
} {
  if (!enabled) {
    return { env: {}, workerKillRecovery: undefined }
  }
  return {
    env: { [WORKER_OOM_SCORE_ADJ_ENV]: '1000' },
    workerKillRecovery: {
      isRecoverable: (method) => REPLAYABLE_METHODS.has(method),
      recover,
      onRecover: (methods) => {
        Log.warn(
          `A static worker was killed while ${describeKilledWork(methods)}, possibly for running out of memory. Trying to recover.`
        )
      },
      maxRetriesPerCall: MAX_KILL_RETRIES_PER_CALL,
      budget,
    },
  }
}

/**
 * Whether static workers recover from being killed: with
 * `experimental.staticGenerationAdaptive`, on Linux, with child process
 * workers (the OOM killer bias needs a separate process).
 */
export function isStaticWorkerKillRecoveryEnabled(
  config: {
    staticGenerationAdaptive?: boolean
    workerThreads?: boolean
  },
  platform: NodeJS.Platform = process.platform
): boolean {
  return (
    !!config.staticGenerationAdaptive &&
    !config.workerThreads &&
    platform === 'linux'
  )
}

/**
 * Free up memory after a static worker was killed, possibly for running out
 * of it: wait for Turbopack to finish shutting down and release its memory
 * (e.g. after persisting its cache). A failed shutdown doesn't stop the
 * retry. Already settled for webpack, which has nothing to wait for.
 */
export async function recoverMemoryAfterWorkerKill({
  pendingShutdown,
}: {
  pendingShutdown: Promise<unknown>
}): Promise<void> {
  await pendingShutdown.catch(() => {})
}
