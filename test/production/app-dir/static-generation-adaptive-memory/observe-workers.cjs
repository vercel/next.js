const Module = require('module')
const childProcess = require('child_process')
const { appendFileSync } = require('fs')
const { join } = require('path')
const { totalmem } = require('os')
const v8 = require('v8')

const observations = join(__dirname, 'worker-memory-observations.jsonl')
const record = (value) =>
  appendFileSync(observations, `${JSON.stringify(value)}\n`)
const originalLoad = Module._load
const instrumented = new Map()
const fork = childProcess.fork
let poolCount = 0

childProcess.fork = function (modulePath, args, options) {
  const child = fork.apply(this, arguments)
  const pool = options?.env?.OBSERVED_STATIC_WORKER_POOL
  if (pool !== undefined) {
    record({ kind: 'spawn', pool: Number(pool), pid: child.pid })
  }
  return child
}

// Keep the real worker pool, probes, scheduler, and page rendering. Only the
// memory sensors read by a probe are controlled: each worker reports retained
// allocations equal to 90% of the machine's memory, without allocating them.
Module._load = function (request, parent, isMain) {
  const exports = originalLoad.call(this, request, parent, isMain)
  if (!exports || typeof exports !== 'object') return exports
  if (
    !exports.Worker &&
    !exports.getStaticWorkerMemoryUsage &&
    !exports.runAdaptiveStaticGeneration
  ) {
    return exports
  }

  const filename = Module._resolveFilename(request, parent).replaceAll(
    '\\',
    '/'
  )
  if (instrumented.has(filename)) return instrumented.get(filename)

  let replacement
  if (filename.endsWith('/next/dist/lib/worker/index.js')) {
    // Workers can also be spawned through the fork server, which reports
    // their pid once its helper process has spawned them.
    const spawn = exports.ForkServer.prototype.spawn
    exports.ForkServer.prototype.spawn = function (modulePath, options) {
      const worker = spawn.call(this, modulePath, options)
      const pool = options?.env?.OBSERVED_STATIC_WORKER_POOL
      if (pool !== undefined) {
        const setPid = worker._setPid
        worker._setPid = function (pid) {
          record({ kind: 'spawn', pool: Number(pool), pid })
          return setPid.call(this, pid)
        }
      }
      return worker
    }
    replacement = {
      ...exports,
      Worker: class extends exports.Worker {
        constructor(workerPath, options) {
          if (options.workerName !== 'Next.js static worker') {
            super(workerPath, options)
            return
          }

          const pool = ++poolCount
          super(workerPath, {
            ...options,
            forkOptions: {
              ...options.forkOptions,
              env: {
                ...options.forkOptions?.env,
                OBSERVED_STATIC_WORKER_POOL: String(pool),
              },
            },
          })
          record({ kind: 'pool', pool, size: options.maxWorkers })
          const probe = this.probeExistingWorkers.bind(this)
          let round = 0
          this.probeExistingWorkers = async (method, timeoutMs, ...args) => {
            if (method !== 'getStaticWorkerMemoryUsage') {
              return probe(method, timeoutMs, ...args)
            }
            // This fixture checks measured allocations. The WorkerPool unit
            // tests exercise the short deadline using a fake clock.
            const samples = await probe(method, 5000, ...args)
            round++
            for (const [slot, sample] of samples) {
              record({ kind: 'probe', pool, round, slot, ...sample })
            }
            return samples
          }

          const step = this.exportPagesAdaptive.bind(this)
          this.exportPagesAdaptive = async (input) => {
            const result = await step(input)
            record({
              kind: 'step',
              pool,
              phase: input.phase,
              slot: input.slot,
              workerId: result.workerId,
              rssLimit: input.limits.rssLimit,
              submitted: input.submit.length,
            })
            return result
          }
        }
      },
    }
  } else if (filename.endsWith('/next/dist/export/worker.js')) {
    replacement = {
      ...exports,
      getStaticWorkerMemoryUsage() {
        const {
          getConstrainedMemory,
        } = require('next/dist/export/static-generation-profile')
        const retained = Math.ceil(
          Math.min(getConstrainedMemory() ?? Infinity, totalmem()) * 0.9
        )
        const getHeapStatistics = v8.getHeapStatistics
        const getRss = process.memoryUsage.rss
        v8.getHeapStatistics = () => ({
          ...getHeapStatistics(),
          used_heap_size: retained,
          external_memory: 0,
        })
        process.memoryUsage.rss = () => retained
        try {
          return exports.getStaticWorkerMemoryUsage()
        } finally {
          v8.getHeapStatistics = getHeapStatistics
          process.memoryUsage.rss = getRss
        }
      },
    }
  } else if (filename.endsWith('/next/dist/export/adaptive/orchestrator.js')) {
    replacement = {
      ...exports,
      runAdaptiveStaticGeneration(options) {
        record({
          kind: 'phase',
          phase: options.phase,
          slots: options.numSlots,
          machineMemoryLimit: options.machineMemoryLimit,
          idleAllocated: options.memory.getIdleAllocated?.(),
          idleRss: options.memory.getIdleRss?.(),
        })
        return exports.runAdaptiveStaticGeneration(options)
      },
    }
  }

  if (replacement) {
    instrumented.set(filename, replacement)
    return replacement
  }
  return exports
}
