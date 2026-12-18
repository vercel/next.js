import fs from 'fs'

/**
 * Environment variable a worker process reads its `oom_score_adj` from. The
 * parent sets it for one pool's workers to bias the OOM killer toward them;
 * the worker removes it, so processes it spawns don't read it again.
 */
export const WORKER_OOM_SCORE_ADJ_ENV = '__NEXT_WORKER_OOM_SCORE_ADJ'

/**
 * On Linux, raise this process's `oom_score_adj`, which biases the kernel's
 * OOM killer toward it when memory runs out. A process may raise its own value
 * without privileges, and the processes it spawns inherit it. Best effort:
 * returns false when it isn't Linux, the value isn't an integer from 1 to
 * 1000, or the write fails (e.g. a restricted `/proc`).
 */
export function applyOomScoreAdj(
  value: string | undefined,
  platform: NodeJS.Platform = process.platform,
  writeFile: (path: string, data: string) => void = fs.writeFileSync
): boolean {
  if (
    platform !== 'linux' ||
    !value ||
    !/^\d+$/.test(value) ||
    Number(value) < 1 ||
    Number(value) > 1000
  ) {
    return false
  }
  try {
    writeFile('/proc/self/oom_score_adj', value)
    return true
  } catch {
    return false
  }
}
