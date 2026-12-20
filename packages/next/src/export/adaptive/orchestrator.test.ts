import { runAdaptiveStaticGeneration } from './orchestrator'
import { WorkerExitError } from '../../lib/worker'
import { createPromiseWithResolvers } from '../../shared/lib/promise-with-resolvers'
import {
  AdaptiveWorkerSession,
  MAX_STEP_WAIT_MS,
  type MemorySnapshot,
} from './worker-session'
import { createAdmissionConfig } from './admission-controller'
import type {
  AdaptiveSessionInput,
  AdaptiveStepInput,
  AdaptiveStepResult,
  AdaptiveTaskInput,
} from './types'
import type { ExportPathEntry } from '../types'

const MB = 1024 * 1024
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

type FakeWorkerBehavior = {
  /** ms to render a page. */
  renderMs?: (path: string) => number
  waitForRender?: () => Promise<void>
  /** Throwing from here simulates the worker process dying mid-page. */
  onPageStart?: (path: string, worker: FakeWorker) => void
  memory?: () => Partial<MemorySnapshot>
  now?: () => number
}

/**
 * Simulates one worker: one step call at a time, session state
 * that is lost when the process "restarts", and a new id after a restart.
 */
class FakeWorker {
  generation = 0
  session: AdaptiveWorkerSession | undefined
  sessionId: string | undefined
  rendered: Array<{ path: string; workerId: string; placement?: string }> = []
  restarts = 0
  private crash: ((err: Error) => void) | undefined
  maxRunning = 0
  running = 0

  constructor(
    readonly slot: number,
    readonly behavior: FakeWorkerBehavior = {}
  ) {}

  get workerId() {
    return `fake-${this.slot}-${this.generation}`
  }

  restart() {
    this.generation++
    this.restarts++
    this.session = undefined
    this.sessionId = undefined
    this.running = 0
    const crash = this.crash
    this.crash = undefined
    crash?.(new WorkerExitError(null, 'SIGKILL'))
  }

  step(input: AdaptiveStepInput): Promise<AdaptiveStepResult> {
    return new Promise<AdaptiveStepResult>((resolve, reject) => {
      this.crash = reject
      if (!this.session || this.sessionId !== input.sessionId) {
        if (!input.session) {
          resolve({
            workerId: this.workerId,
            needsSession: true,
            results: [],
            refused: input.submit.map((task) => task.id),
            status: {
              running: 0,
              queued: 0,
              capacity: 0,
              saturated: false,
              rss: 0,
              rawRss: 0,
              memoryUsage: 0,
            },
          })
          return
        }
        const generation = this.generation
        this.sessionId = input.sessionId
        this.session = new AdaptiveWorkerSession({
          workerId: this.workerId,
          config: createAdmissionConfig({
            maxConcurrency: input.limits.maxConcurrency,
          }),
          now: this.behavior.now ?? (() => Date.now()),
          readMemory: () => ({
            eventLoopUtilization: 0.1,
            heapUsed: 100 * MB,
            rss: 200 * MB,
            liveRss: 200 * MB,
            heapLimit: 1000 * MB,
            postGcHeap: 100 * MB,
            ...this.behavior.memory?.(),
          }),
          exportPage: async (task: AdaptiveTaskInput) => {
            this.running++
            this.maxRunning = Math.max(this.maxRunning, this.running)
            try {
              this.behavior.onPageStart?.(task.exportPath.path, this)
              await (this.behavior.waitForRender?.() ??
                sleep(this.behavior.renderMs?.(task.exportPath.path) ?? 1))
              if (this.generation !== generation) {
                // The process died; this render never reports back.
                return new Promise<never>(() => {})
              }
              this.rendered.push({
                path: task.exportPath.path,
                workerId: this.workerId,
                placement: task.placement,
              })
              return {
                path: task.exportPath.path,
                page: task.exportPath.page,
                pageKey: task.exportPath.path,
                result: {
                  cacheControl: { revalidate: false, expire: undefined },
                  duration: 1,
                },
              }
            } finally {
              this.running--
            }
          },
        })
      }
      const session = this.session
      const generation = this.generation
      session.tick()
      session.step(input).then(
        (result) => {
          if (this.generation === generation) resolve(result)
        },
        (err) => {
          if (this.generation === generation) reject(err)
        }
      )
    })
  }
}

const exportPaths = (count: number, prefix = '/p'): ExportPathEntry[] =>
  Array.from({ length: count }, (_, i) => ({
    page: `${prefix}/[id]`,
    path: `${prefix}/${i}`,
  }))

function run(
  workers: FakeWorker[],
  paths: ExportPathEntry[],
  overrides: Partial<Parameters<typeof runAdaptiveStaticGeneration>[0]> = {}
) {
  const logs: string[] = []
  const promise = runAdaptiveStaticGeneration({
    exportPaths: paths,
    phase: 'initial',
    sessionId: 'session-1',
    session: {} as AdaptiveSessionInput,
    getPageKey: (exportPath) => exportPath.path,
    numSlots: workers.length,
    chunkSize: 5,
    maxConcurrency: undefined,
    machineMemoryLimit: 16 * 1024 * MB,
    memory: { mode: 'processes', getRss: () => 100 * MB },
    callStep: (slot, input) => workers[slot].step(input),
    log: (message) => logs.push(message),
    ...overrides,
  })
  return { promise, logs }
}

describe('runAdaptiveStaticGeneration', () => {
  afterEach(() => {
    jest.useRealTimers()
  })

  it('renders every page once and returns results in input order', async () => {
    const workers = [new FakeWorker(0), new FakeWorker(1), new FakeWorker(2)]
    const paths = exportPaths(100)
    const { promise, logs } = run(workers, paths)
    const results = await promise
    expect(results.map((r) => r.path)).toEqual(paths.map((p) => p.path))
    expect(logs).toEqual([])
    const rendered = workers.flatMap((w) => w.rendered.map((r) => r.path))
    expect(rendered.sort()).toEqual(paths.map((p) => p.path).sort())
  })

  it('packs short routes without losing placement or overfilling the tail', async () => {
    const workers = [new FakeWorker(0), new FakeWorker(1)]
    const paths = exportPaths(30).map(({ path }) => ({ path, page: path }))
    const batches: AdaptiveTaskInput[][] = []
    const { promise } = run(workers, paths, {
      callStep(slot, input) {
        if (input.submit.length) batches.push(input.submit)
        return workers[slot].step(input)
      },
    })
    expect((await promise).map((r) => r.path)).toEqual(paths.map((p) => p.path))
    expect(batches[0]).toHaveLength(5)
    expect(batches.at(-1)).toHaveLength(1)
    for (const task of batches.flat()) {
      expect(task.placement).toBe(`claim:${task.exportPath.page}`)
    }
  })

  it('reclaims refused packed routes in order without stealing the last route', async () => {
    jest.useFakeTimers()
    const paths = exportPaths(30).map(({ path }) => ({ path, page: path }))
    const workers = [
      new FakeWorker(0, {
        memory: () => ({ heapUsed: 800 * MB }),
        renderMs: () => 100,
      }),
      new FakeWorker(1),
    ]
    const { promise } = run(workers, paths)
    await jest.runAllTimersAsync()
    expect((await promise).map((r) => r.path)).toEqual(paths.map((p) => p.path))

    // Worker 0 accepts only /p/0. Routes 1–3 are unowned, but 4 is
    // still owned by worker 0 until worker 1 helps at the tail.
    const refused = workers[1].rendered.filter((r) =>
      r.placement?.startsWith('refused-by-')
    )
    expect(refused.map((r) => r.placement)).toEqual([
      'refused-by-fake-0-0;claim:/p/1',
      'refused-by-fake-0-0;claim:/p/2',
      'refused-by-fake-0-0;claim:/p/3',
      'refused-by-fake-0-0;help:/p/4',
    ])
  })

  it('retries every route from a crashed packed chunk in isolation', async () => {
    const paths = exportPaths(20).map(({ path }) => ({ path, page: path }))
    const worker = new FakeWorker(0)
    const batches: AdaptiveTaskInput[][] = []
    const { promise } = run([worker], paths, {
      callStep(_slot, input) {
        if (input.submit.length) batches.push(input.submit)
        if (batches.length === 1) {
          return Promise.reject(new WorkerExitError(null, 'SIGKILL'))
        }
        return worker.step(input)
      },
    })
    expect((await promise).map((r) => r.path)).toEqual(paths.map((p) => p.path))
    const [lost, ...rest] = batches
    expect(lost).toHaveLength(5)
    const retries = rest.filter((batch) => batch.some((task) => task.isolate))
    for (const batch of retries) expect(batch).toHaveLength(1)
    expect(retries.map(([task]) => task.id).sort((a, b) => a - b)).toEqual(
      lost.map((task) => task.id)
    )
  })

  describe('workers killed from outside the pool', () => {
    /**
     * Kills slot 0's first step that hands out pages, then records every
     * step that hands out pages, and whether the orchestrator had already
     * learned about the kill.
     */
    function runWithKill(
      workers: FakeWorker[],
      onWorkerKilled: () => Promise<boolean>,
      overrides: Partial<Parameters<typeof runAdaptiveStaticGeneration>[0]> = {}
    ) {
      let killed = false
      let afterKill = false
      const submits: Array<{ slot: number; afterKill: boolean }> = []
      const result = run(workers, exportPaths(60), {
        onWorkerKilled: () => {
          afterKill = true
          return onWorkerKilled()
        },
        callStep(slot, input) {
          if (input.submit.length > 0) {
            if (!killed && slot === 0) {
              killed = true
              return Promise.reject(new WorkerExitError(null, 'SIGKILL'))
            }
            submits.push({ slot, afterKill })
          }
          return workers[slot].step(input)
        },
        ...overrides,
      })
      return { ...result, submits }
    }

    it('hands out no pages until the recovery settles, then retries the lost ones', async () => {
      const workers = [new FakeWorker(0), new FakeWorker(1)]
      const recovery = createPromiseWithResolvers<boolean>()
      const onWorkerKilled = jest.fn(() => recovery.promise)
      const { promise, submits } = runWithKill(workers, onWorkerKilled)

      await sleep(20)
      expect(onWorkerKilled).toHaveBeenCalledTimes(1)
      const handedOutWhileRecovering = submits.filter((s) => s.afterKill)
      expect(handedOutWhileRecovering).toEqual([])

      recovery.resolve(true)
      const results = await promise
      expect(results.map((r) => r.path)).toEqual(
        exportPaths(60).map((p) => p.path)
      )
      expect(onWorkerKilled).toHaveBeenCalledTimes(1)
    })

    it('runs one slot fewer after a kill until the cooldown passes', async () => {
      const paused = runWithKill(
        [new FakeWorker(0), new FakeWorker(1), new FakeWorker(2)],
        () => Promise.resolve(true),
        { now: () => 0 }
      )
      await paused.promise
      expect(paused.submits.filter((s) => s.afterKill && s.slot === 2)).toEqual(
        []
      )
      expect(paused.submits.some((s) => s.afterKill && s.slot === 1)).toBe(true)

      let clock = 0
      const restored = runWithKill(
        [new FakeWorker(0), new FakeWorker(1), new FakeWorker(2)],
        async () => {
          clock += 60_000
          return true
        },
        { now: () => clock }
      )
      await restored.promise
      expect(restored.submits.some((s) => s.afterKill && s.slot === 2)).toBe(
        true
      )
    })

    it('fails the build when the recovery gives up', async () => {
      const { promise } = runWithKill(
        [new FakeWorker(0), new FakeWorker(1)],
        () => Promise.resolve(false)
      )
      await expect(promise).rejects.toThrow(
        'build workers kept getting killed from outside the build, possibly for running out of memory'
      )
    })

    it('treats a worker the pool killed itself like any other crash', async () => {
      const onWorkerKilled = jest.fn(() => Promise.resolve(true))
      const worker = new FakeWorker(0)
      let first = true
      const { promise } = run([worker], exportPaths(10), {
        onWorkerKilled,
        callStep(_slot, input) {
          if (first && input.submit.length > 0) {
            first = false
            return Promise.reject(
              new WorkerExitError(null, 'SIGKILL', undefined, {
                killedByPool: true,
              })
            )
          }
          return worker.step(input)
        },
      })
      expect(await promise).toHaveLength(10)
      expect(onWorkerKilled).not.toHaveBeenCalled()
    })
  })

  it('spreads a run of slow pages across workers', async () => {
    // Preserve the relative render times regardless of the host's timer
    // resolution or how long the test process is descheduled.
    jest.useFakeTimers()
    const slow = (path: string) => (Number(path.split('/')[2]) >= 40 ? 30 : 1)
    const workers = [
      new FakeWorker(0, { renderMs: slow }),
      new FakeWorker(1, { renderMs: slow }),
    ]
    const { promise } = run(workers, exportPaths(60))
    await jest.runAllTimersAsync()
    await promise
    const slowCount = (w: FakeWorker) =>
      w.rendered.filter((r) => Number(r.path.split('/')[2]) >= 40).length
    expect(slowCount(workers[0])).toBeGreaterThan(3)
    expect(slowCount(workers[1])).toBeGreaterThan(3)
  })

  it('reroutes pages a saturated worker refuses', async () => {
    jest.useFakeTimers()
    const workers = [
      // Keep worker 0 busy so worker 1 can pick up the pages it refuses.
      new FakeWorker(0, {
        memory: () => ({ heapUsed: 800 * MB }),
        renderMs: () => 30,
      }),
      new FakeWorker(1),
    ]
    const { promise } = run(workers, exportPaths(40))
    await jest.runAllTimersAsync()
    await promise
    // The saturated worker only ever takes one page at a time.
    expect(workers[0].maxRunning).toBe(1)
    expect(workers[1].rendered.length).toBeGreaterThan(
      workers[0].rendered.length
    )
    expect(
      workers[1].rendered.some((r) => r.placement?.startsWith('refused-by-'))
    ).toBe(true)
  })

  it.each([false, true])(
    'reserves memory retained by idle workers with workerThreads=%s',
    async (workerThreads) => {
      const workers = [
        new FakeWorker(0, {
          memory: () => ({
            liveRss: 400 * MB,
            rss: workerThreads ? 0 : 450 * MB,
          }),
        }),
      ]
      const { promise } = run(workers, exportPaths(30), {
        machineMemoryLimit: 2 * 1024 * MB,
        memory: workerThreads
          ? {
              mode: 'threads',
              getRss: () => 1500 * MB,
              getParentAllocated: () => 100 * MB,
              getIdleAllocated: () => 1200 * MB,
            }
          : {
              mode: 'processes',
              getRss: () => 100 * MB,
              getIdleAllocated: () => 1200 * MB,
              getIdleRss: () => 1250 * MB,
            },
        maxConcurrency: 8,
      })
      expect(await promise).toHaveLength(30)
      expect(workers[0].maxRunning).toBe(1)
    }
  )

  it('includes idle process RSS in the machine-wide safeguard', async () => {
    const workers = [new FakeWorker(0)]
    let clock = 0
    const { promise, logs } = run(workers, exportPaths(30), {
      // Each scheduling pass is a second later.
      now: () => (clock += 1000),
      machineMemoryLimit: 2 * 1024 * MB,
      memory: {
        mode: 'processes',
        getRss: () => 100 * MB,
        getIdleAllocated: () => 0,
        getIdleRss: () => 1900 * MB,
      },
      maxConcurrency: 8,
      chunkSize: 5,
    })
    expect(await promise).toHaveLength(30)
    // Drain each admitted chunk before sending more while idle processes
    // keep the machine above its RSS threshold.
    expect(workers[0].maxRunning).toBe(5)
    // RSS stayed high for longer than a moment: say so, once.
    expect(logs).toEqual([
      expect.stringContaining(
        "Static generation is close to the machine's memory limit: build processes hold 2.1 GB of the 1.8 GB they may use"
      ),
    ])
  })

  it("doesn't warn about RSS that is high only briefly", async () => {
    const workers = [new FakeWorker(0)]
    const { promise, logs } = run(workers, exportPaths(30), {
      machineMemoryLimit: 2 * 1024 * MB,
      memory: {
        mode: 'processes',
        getRss: () => 100 * MB,
        getIdleAllocated: () => 0,
        getIdleRss: () => 1900 * MB,
      },
      maxConcurrency: 8,
      now: () => 0,
    })
    expect(await promise).toHaveLength(30)
    expect(logs).toEqual([])
  })

  it('preserves an exhausted worker budget while making serial progress', async () => {
    const workers = [new FakeWorker(0)]
    const budgets: Array<number | undefined> = []
    const { promise } = run(workers, exportPaths(20), {
      machineMemoryLimit: 1024 * MB,
      memory: { mode: 'processes', getRss: () => 1024 * MB * 0.85 },
      maxConcurrency: 8,
      callStep: (slot, input) => {
        budgets.push(input.limits.rssLimit)
        return workers[slot].step(input)
      },
    })
    expect(await promise).toHaveLength(20)
    expect(budgets.length).toBeGreaterThan(0)
    expect(budgets.every((budget) => budget === 0)).toBe(true)
    expect(workers[0].maxRunning).toBe(1)
  })

  it('keeps worker threads concurrent when shared process memory has headroom', async () => {
    let now = 0
    const workers = [0, 1].map(
      (slot) =>
        new FakeWorker(slot, {
          now: () => (now += 1000),
          memory: () => ({ rss: 0, liveRss: 400 * MB }),
        })
    )
    const { promise } = run(workers, exportPaths(100), {
      machineMemoryLimit: 2 * 1024 * MB,
      memory: {
        mode: 'threads',
        getRss: () => 1024 * MB,
        getParentAllocated: () => 200 * MB,
      },
      maxConcurrency: 8,
    })
    expect(await promise).toHaveLength(100)
    for (const worker of workers) {
      expect(worker.maxRunning).toBe(8)
    }
  })

  it('drains worker threads when shared process RSS reaches the machine limit', async () => {
    const workers = [
      new FakeWorker(0, {
        // There may be no allocation estimate yet, but process-wide RSS
        // still includes native allocations and every worker thread.
        memory: () => ({ rss: 0, liveRss: 0 }),
      }),
    ]
    const { promise } = run(workers, exportPaths(30), {
      machineMemoryLimit: 2 * 1024 * MB,
      memory: {
        mode: 'threads',
        getRss: () => 2000 * MB,
        getParentAllocated: () => 100 * MB,
      },
      maxConcurrency: 8,
      chunkSize: 5,
    })
    expect(await promise).toHaveLength(30)
    // Finish each admitted chunk before prefetching another one.
    expect(workers[0].maxRunning).toBe(5)
  })

  it('retries pages from a crashed worker one at a time', async () => {
    jest.useFakeTimers()
    let crashed = false
    const crashOnce = (path: string, worker: FakeWorker) => {
      if (path === '/p/7' && !crashed) {
        crashed = true
        setTimeout(() => worker.restart(), 0)
      }
    }
    const workers = [
      new FakeWorker(0, { onPageStart: crashOnce, renderMs: () => 3 }),
      new FakeWorker(1, { onPageStart: crashOnce, renderMs: () => 3 }),
    ]
    const { promise, logs } = run(workers, exportPaths(30))
    await jest.runAllTimersAsync()
    const results = await promise
    expect(results.map((r) => r.path)).toEqual(
      exportPaths(30).map((p) => p.path)
    )
    expect(logs.some((l) => l.includes('crashed build worker'))).toBe(true)
    const retried = workers
      .flatMap((w) => w.rendered)
      .filter((r) => r.placement === 'retry-after-crashed')
    expect(retried.map((r) => r.path)).toContain('/p/7')
  })

  it('advertises no capacity while an isolated retry is running', async () => {
    const worker = new FakeWorker(0)
    const step = worker.step({
      sessionId: 'retry',
      session: {} as AdaptiveSessionInput,
      phase: 'initial',
      slot: 0,
      submit: [{ id: 0, exportPath: exportPaths(1)[0], isolate: true }],
      wait: 'capacity',
      limits: { maxConcurrency: 8, rssLimit: undefined },
    })
    expect(worker.session!.status().capacity).toBe(0)
    expect((await step).status.capacity).toBeGreaterThan(0)
  })

  it('fails the build when a page keeps crashing workers', async () => {
    jest.useFakeTimers()
    const alwaysCrash = (path: string, worker: FakeWorker) => {
      if (path === '/p/3') setTimeout(() => worker.restart(), 0)
    }
    const workers = [
      new FakeWorker(0, { onPageStart: alwaysCrash }),
      new FakeWorker(1, { onPageStart: alwaysCrash }),
    ]
    const { promise } = run(workers, exportPaths(10))
    const [outcome] = await Promise.all([
      promise.then(
        () => null,
        (err: unknown) => err
      ),
      jest.runAllTimersAsync(),
    ])
    expect(outcome).toBeInstanceOf(Error)
    expect((outcome as Error).message).toBe(
      'Static generation failed: rendering "/p/3" crashed the build worker 3 times.'
    )
  })

  it('escapes control characters in paths when recovering from a crash', async () => {
    jest.useFakeTimers()
    let crashed = false
    const crashOnce = (path: string, worker: FakeWorker) => {
      if (path === '/p/0\nforged' && !crashed) {
        crashed = true
        setTimeout(() => worker.restart(), 0)
      }
    }
    const workers = [new FakeWorker(0, { onPageStart: crashOnce })]
    const paths = exportPaths(3)
    paths[0].path = '/p/0\nforged'
    const { promise, logs } = run(workers, paths)

    await jest.runAllTimersAsync()
    expect(await promise).toHaveLength(3)
    const recovery = logs.find((line) => line.includes('crashed build worker'))
    expect(recovery).toContain('/p/0\\nforged')
    expect(recovery).not.toContain('\n')
  })

  it('re-sends the session to a worker that restarted between steps', async () => {
    const workers = [new FakeWorker(0)]
    let restarted = false
    const { promise } = run(workers, exportPaths(40), {
      callStep: (slot, input) => {
        if (!restarted && input.submit.some((t) => t.id === 20)) {
          restarted = true
          // Restart while idle: the next step reaches a fresh process.
          workers[slot].generation++
          workers[slot].session = undefined
        }
        return workers[slot].step(input)
      },
    })
    const results = await promise
    expect(results).toHaveLength(40)
  })

  it('fails on unexpected errors from the page export', async () => {
    const workers = [new FakeWorker(0)]
    const { promise } = run(workers, exportPaths(5), {
      callStep: async () => {
        throw new Error('boom')
      },
    })
    await expect(promise).rejects.toThrow('boom')
  })

  it.each([
    { concurrency: 1, error: new Error('boom') },
    { concurrency: 1, error: undefined },
    { concurrency: 2, error: new Error('boom') },
    { concurrency: 2, error: undefined },
  ])(
    'stops queued exports after $error with concurrency $concurrency',
    async ({ concurrency, error }) => {
      jest.useFakeTimers()
      const started: string[] = []
      const worker = new FakeWorker(0, {
        onPageStart: (path) => {
          started.push(path)
          if (path === '/p/0') throw error
        },
      })
      const input: AdaptiveStepInput = {
        sessionId: 'session-1',
        slot: 0,
        phase: 'initial',
        session: {} as AdaptiveSessionInput,
        submit: exportPaths(3).map((exportPath, id) => ({ id, exportPath })),
        wait: 'drained',
        limits: { maxConcurrency: concurrency, rssLimit: undefined },
      }

      await expect(worker.step(input)).rejects.toBe(error)
      const session = worker.session!
      const expectedStarted = exportPaths(concurrency).map(({ path }) => path)
      expect(started).toEqual(expectedStarted)

      // The timer and any pages already rendering may still finish after
      // the error, but neither should restart the queued exports.
      session.tick()
      await jest.runAllTimersAsync()
      expect(session.status().running).toBe(0)
      expect(started).toEqual(expectedStarted)

      // Keep the first error, including an undefined rejection, and refuse
      // to admit more work into the failed session.
      await expect(session.step(input)).rejects.toBe(error)
      session.tick()
      expect(started).toEqual(expectedStarted)
      expect(session.status().queued).toBe(3 - concurrency)
    }
  )

  it('cancels queued exports on other workers when the build fails', async () => {
    jest.useFakeTimers()
    const finishRender = createPromiseWithResolvers<void>()
    const onCancel = jest.fn()
    const workers = [
      new FakeWorker(0, {
        onPageStart: () => {
          throw new Error('boom')
        },
      }),
      new FakeWorker(1, {
        waitForRender: () => finishRender.promise,
      }),
    ]
    const { promise } = run(
      workers,
      [...exportPaths(20, '/a'), ...exportPaths(20, '/b')],
      {
        maxConcurrency: 1,
        // Fits the worker's capacity (one rendering, two queued), so it
        // accepts the whole chunk and its step waits instead of returning
        // refused pages right away.
        chunkSize: 3,
        callStep: async (slot, input) => {
          const result = await workers[slot].step(input)
          if (slot === 1 && input.cancel) onCancel()
          return result
        },
      }
    )
    await expect(promise).rejects.toThrow('boom')
    expect(workers[1].session!.status()).toMatchObject({
      running: 1,
      queued: 2,
    })

    // Finish the in-flight step while keeping the page render blocked.
    await jest.advanceTimersByTimeAsync(MAX_STEP_WAIT_MS)
    expect(onCancel).toHaveBeenCalledTimes(1)
    expect(workers[1].session!.status()).toMatchObject({
      running: 1,
      queued: 0,
    })
    finishRender.resolve()
    await jest.runAllTimersAsync()
    expect(workers[1].session!.status()).toMatchObject({
      running: 0,
      queued: 0,
    })
    expect(workers[1].rendered.map((r) => r.path)).toEqual(['/b/0'])
  })

  it('gives idle workers one page at a time while the machine is over its memory budget', async () => {
    const workers = [
      // Worker 0 holds most of the machine's memory budget...
      new FakeWorker(0, {
        memory: () => ({ liveRss: 1500 * MB, rss: 1500 * MB }),
      }),
      // ...while worker 1 has plenty of headroom of its own.
      new FakeWorker(1, {
        memory: () => ({ liveRss: 100 * MB, rss: 100 * MB }),
      }),
    ]
    const reported = new Set<number>()
    const chunksAfterFirstStep: number[][] = [[], []]
    const { promise, logs } = run(
      workers,
      [...exportPaths(20, '/a'), ...exportPaths(20, '/b')],
      {
        machineMemoryLimit: 2 * 1024 * MB,
        memory: { mode: 'processes', getRss: () => 100 * MB },
        maxConcurrency: 8,
        chunkSize: 5,
        callStep: (slot, input) => {
          if (reported.has(slot) && input.submit.length > 0) {
            chunksAfterFirstStep[slot].push(input.submit.length)
          }
          return workers[slot].step(input).finally(() => reported.add(slot))
        },
      }
    )
    expect(await promise).toHaveLength(40)
    // Once worker memory is known, the machine is over budget: even the worker
    // with headroom only gets a page after draining the previous one.
    expect(chunksAfterFirstStep[1].length).toBeGreaterThan(0)
    expect(chunksAfterFirstStep[1].every((size) => size === 1)).toBe(true)
    // Said once, although the limit holds for the rest of the build.
    expect(logs).toEqual([
      "Static generation reached its memory limit: build workers are using 1.5 GB of their 1.6 GB budget (2.0 GB available to the build). Each worker now renders one page at a time until memory frees up. To avoid this, lower `experimental.staticGenerationMaxConcurrency` or `experimental.cpus`, use a build machine with more RAM, or raise the build container's memory limit.",
    ])
  })

  it('accounts for live workers before the first dispatch', async () => {
    const workers = [new FakeWorker(0), new FakeWorker(1)]
    const firstSubmissions = new Map<number, number>()
    const { promise } = run(
      workers,
      [...exportPaths(10, '/a'), ...exportPaths(10, '/b')],
      {
        machineMemoryLimit: 2 * 1024 * MB,
        memory: {
          mode: 'processes',
          getRss: () => 100 * MB,
          initialWorkers: new Map(
            workers.map((worker) => {
              const bytes = (worker.slot === 0 ? 1500 : 100) * MB
              return [
                worker.slot,
                { workerId: worker.workerId, allocated: bytes, rss: bytes },
              ]
            })
          ),
        },
        chunkSize: 5,
        callStep: (slot, input) => {
          if (!firstSubmissions.has(slot)) {
            firstSubmissions.set(slot, input.submit.length)
          }
          return workers[slot].step(input)
        },
      }
    )
    expect(await promise).toHaveLength(20)
    expect(firstSubmissions).toEqual(
      new Map([
        [0, 1],
        [1, 1],
      ])
    )
  })

  it.each(['active', 'idle'])(
    'reserves memory for an unmeasured %s worker without warning',
    async (unmeasured) => {
      const workers = [new FakeWorker(0)]
      const submissions: number[] = []
      const machineMemoryLimit = 2 * 1024 * MB
      let now = 0
      const { promise, logs } = run(workers, exportPaths(10), {
        machineMemoryLimit,
        memory: {
          mode: 'processes',
          getRss: () => 100 * MB,
          initialWorkers:
            unmeasured === 'active'
              ? new Map([[0, { reserved: machineMemoryLimit }]])
              : undefined,
          idleReservedMemory: unmeasured === 'idle' ? machineMemoryLimit : 0,
        },
        now: () => (now += 6000),
        callStep: (slot, input) => {
          if (input.submit.length > 0) submissions.push(input.submit.length)
          return workers[slot].step(input)
        },
      })
      expect(await promise).toHaveLength(10)
      expect(submissions[0]).toBe(1)
      if (unmeasured === 'active') {
        expect(submissions.some((size) => size > 1)).toBe(true)
      }
      expect(logs).toEqual([])
    }
  )

  it('honors a configured max concurrency', async () => {
    const workers = [new FakeWorker(0, { renderMs: () => 5 })]
    const { promise } = run(workers, exportPaths(50), { maxConcurrency: 3 })
    await promise
    expect(workers[0].maxRunning).toBeLessThanOrEqual(3)
  })

  it('keeps each route on one worker until the end of the build', async () => {
    const workers = [
      new FakeWorker(0, { renderMs: () => 2 }),
      new FakeWorker(1, { renderMs: () => 2 }),
    ]
    const paths = [
      ...exportPaths(20, '/a'),
      ...exportPaths(20, '/b'),
      ...exportPaths(20, '/c'),
      // The last route is long, so the other worker helps with it.
      ...exportPaths(60, '/d'),
    ]
    const { promise } = run(workers, paths)
    const results = await promise
    expect(results.map((r) => r.path)).toEqual(paths.map((p) => p.path))
    const rendered = workers.flatMap((w) => w.rendered)
    for (const route of ['/a', '/b', '/c']) {
      const byWorker = new Set(
        rendered
          .filter((r) => r.path.startsWith(route + '/'))
          .map((r) => r.workerId)
      )
      // Only the last route can be shared, when the other worker helps.
      expect(byWorker.size).toBe(1)
    }
    expect(rendered.some((r) => r.placement?.startsWith('help:'))).toBe(true)
  })
})
