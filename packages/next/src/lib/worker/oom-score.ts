import fs from 'fs'

/**
 * Environment variable that opts a worker process into the OOM killer bias
 * (`'1'`). The parent sets it for one pool's workers; the worker removes it,
 * so processes it spawns don't read it again.
 */
export const WORKER_OOM_SCORE_ADJ_ENV = '__NEXT_WORKER_OOM_SCORE_ADJ'

/**
 * The highest `oom_score_adj`, which makes the OOM killer more likely to pick
 * this process.
 */
const MAX_OOM_SCORE_ADJ = '1000'

/**
 * On Linux, raise this process's `oom_score_adj` to the maximum, which makes
 * the kernel's OOM killer more likely to pick it when memory runs out (not
 * guaranteed: it also depends on other processes' adjustments and on whether
 * the cgroup kills all of its processes together). A process may
 * raise its own value without privileges, and the processes it spawns inherit
 * it. Best effort: returns false when `enabled` is false, it isn't Linux, or
 * the write fails (e.g. a restricted `/proc`).
 */
export function applyOomScoreAdj(
  enabled: boolean,
  platform: NodeJS.Platform = process.platform,
  writeFile: (path: string, data: string) => void = fs.writeFileSync
): boolean {
  if (!enabled || platform !== 'linux') {
    return false
  }
  try {
    writeFile('/proc/self/oom_score_adj', MAX_OOM_SCORE_ADJ)
    return true
  } catch {
    return false
  }
}
