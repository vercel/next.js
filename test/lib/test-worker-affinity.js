//@ts-check

const { spawnSync } = require('child_process')

/**
 * Parse a Linux CPU list string (e.g. "0-15", "0-3,8-11", "0,2,4") into a
 * sorted array of unique non-negative CPU IDs.
 *
 * @param {string} text
 * @returns {number[]}
 */
function parseCpuList(text) {
  const cpus = new Set()
  for (const rawPart of text.trim().split(',')) {
    const part = rawPart.trim()
    if (!part) continue
    const rangeMatch = part.match(/^(\d+)-(\d+)$/)
    if (rangeMatch) {
      const start = Number(rangeMatch[1])
      const end = Number(rangeMatch[2])
      if (
        !Number.isSafeInteger(start) ||
        !Number.isSafeInteger(end) ||
        end < start
      ) {
        return []
      }
      for (let cpu = start; cpu <= end; cpu++) {
        cpus.add(cpu)
      }
      continue
    }
    if (/^\d+$/.test(part)) {
      cpus.add(Number(part))
      continue
    }
    return []
  }
  return Array.from(cpus).sort((a, b) => a - b)
}

/**
 * Compute a balanced slice of `workerCpus` CPU IDs from `allowedCpus` for a
 * given worker slot in `[0, concurrency)`.
 *
 * @param {number[]} allowedCpus
 * @param {number} slot
 * @param {number} concurrency
 * @param {number} workerCpus
 * @returns {string | null}
 */
function getWorkerCpuAffinity(allowedCpus, slot, concurrency, workerCpus) {
  if (
    !Array.isArray(allowedCpus) ||
    allowedCpus.length === 0 ||
    !Number.isInteger(workerCpus) ||
    workerCpus <= 0 ||
    workerCpus >= allowedCpus.length ||
    !Number.isInteger(concurrency) ||
    concurrency <= 0 ||
    !Number.isInteger(slot) ||
    slot < 0
  ) {
    return null
  }
  const start = Math.floor(
    ((slot % concurrency) * allowedCpus.length) / concurrency
  )
  const slice = []
  for (let i = 0; i < workerCpus; i++) {
    slice.push(allowedCpus[(start + i) % allowedCpus.length])
  }
  return slice.join(',')
}

/**
 * Read the current process's allowed CPU list using `taskset -pc <pid>`.
 *
 * @returns {number[] | null}
 */
function readCurrentProcessCpus() {
  const res = spawnSync('taskset', ['-pc', String(process.pid)], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'ignore'],
  })
  if (res.status !== 0 || !res.stdout) return null
  const colonIdx = res.stdout.lastIndexOf(':')
  if (colonIdx === -1) return null
  const cpus = parseCpuList(res.stdout.slice(colonIdx + 1))
  return cpus.length > 0 ? cpus : null
}

/**
 * Build per-slot CPU affinity masks for `run-tests.js` workers when
 * `NEXT_TEST_WORKER_CPUS` is set on Linux and `taskset` is available.
 *
 * Pinning each concurrent test worker to a smaller CPU slice caps both Rust's
 * `std::thread::available_parallelism()` (Turbopack Tokio workers) and Node's
 * `os.availableParallelism()` (Next.js static-gen workers) via
 * `sched_getaffinity` without emitting the stderr warning from
 * `TURBO_TASKS_AVAILABLE_PARALLELISM`.
 *
 * @param {{
 *   workerCpusRaw: string | undefined,
 *   concurrency: number,
 *   platform?: NodeJS.Platform,
 *   readAllowedCpus?: () => number[] | null,
 * }} opts
 * @returns {{ totalCpus: number, workerCpus: number, slotCpuLists: string[] } | null}
 */
function resolveWorkerCpuPlan({
  workerCpusRaw,
  concurrency,
  platform = process.platform,
  readAllowedCpus = readCurrentProcessCpus,
}) {
  if (platform !== 'linux' || !workerCpusRaw) return null
  const workerCpus = Number.parseInt(workerCpusRaw, 10)
  if (!Number.isInteger(workerCpus) || workerCpus <= 0) return null
  if (!Number.isInteger(concurrency) || concurrency <= 1) return null

  const allowedCpus = readAllowedCpus()
  if (!allowedCpus || workerCpus >= allowedCpus.length) return null

  const slotCpuLists = []
  for (let slot = 0; slot < concurrency; slot++) {
    const list = getWorkerCpuAffinity(
      allowedCpus,
      slot,
      concurrency,
      workerCpus
    )
    if (!list) return null
    slotCpuLists.push(list)
  }

  return {
    totalCpus: allowedCpus.length,
    workerCpus,
    slotCpuLists,
  }
}

module.exports = {
  parseCpuList,
  getWorkerCpuAffinity,
  resolveWorkerCpuPlan,
}
