import { EventEmitter } from 'events'
import fs from 'fs'
import os from 'os'
import path from 'path'
import { PassThrough } from 'stream'
import {
  CHILD_MESSAGE_INITIALIZE,
  CHILD_MESSAGE_CALL,
  CHILD_MESSAGE_END,
  CHILD_MESSAGE_NOTIFY,
  PARENT_MESSAGE_OK,
  PARENT_MESSAGE_CLIENT_ERROR,
  PARENT_MESSAGE_SETUP_ERROR,
  PARENT_MESSAGE_CUSTOM,
  PARENT_MESSAGE_READY,
  PARENT_MESSAGE_LOAD_ERROR,
  type ChildMessage,
} from './types'
import { createMessageHandler } from './worker-child-common'

// ---------------------------------------------------------------------------
// Fake child process used for all tests
// ---------------------------------------------------------------------------
class FakeChildProcess extends EventEmitter {
  stdout = new PassThrough()
  stderr = new PassThrough()
  pid = 1234
  killed = false
  /** messages sent by the pool (INITIALIZE, CALL, END) */
  sent: unknown[][] = []
  /**
   * Like a real child, stdout/stderr end once the worker exits. Set to true to
   * model a pipe that stays open after exit (e.g. held by a grandchild).
   */
  keepStdioOpenOnExit = false

  // Set only on the worker_threads.Worker double (see the mock below).
  // `declare` so ordinary child-process doubles don't get these properties.
  declare isFakeThread?: boolean
  declare postMessage?: (msg: unknown) => void
  declare terminate?: jest.Mock<Promise<number>, []>

  emit(event: string | symbol, ...args: any[]): boolean {
    const result = super.emit(event, ...args)
    if (event === 'exit' && !this.keepStdioOpenOnExit) {
      this.stdout.end()
      this.stderr.end()
    }
    return result
  }

  send(message: unknown, _cb?: () => void): boolean {
    this.sent.push(message as unknown[])
    return true
  }

  kill(signal?: string): boolean {
    this.killed = true
    // Emit exit asynchronously to mimic real behavior
    setImmediate(() => {
      this.emit('exit', signal === 'SIGKILL' ? null : 1, signal ?? null)
    })
    return true
  }
}

// ---------------------------------------------------------------------------
// Mock child_process.fork to return controllable FakeChildProcess instances
// ---------------------------------------------------------------------------
let spawnedProcesses: FakeChildProcess[] = []
/**
 * Errors the worker_threads.Worker double throws from its constructor, one per
 * construction, before it starts succeeding again.
 */
let mockThreadConstructorErrors: Error[] = []

jest.mock('child_process', () => ({
  fork: jest.fn(() => {
    const proc = new FakeChildProcess()
    spawnedProcesses.push(proc)
    return proc
  }),
}))

jest.mock('worker_threads', () => {
  // A worker_threads.Worker double: `instanceof Worker` holds (so the pool
  // takes its thread code path), messages go through postMessage, it is
  // stopped with terminate(), and 'exit' carries only an exit code.
  const Worker = jest.fn().mockImplementation(() => {
    const error = mockThreadConstructorErrors.shift()
    if (error) {
      throw error
    }
    const thread = new FakeChildProcess()
    thread.isFakeThread = true
    thread.postMessage = (msg: unknown) => {
      thread.sent.push(msg as unknown[])
    }
    thread.terminate = jest.fn(() => {
      thread.killed = true
      setImmediate(() => thread.emit('exit', 1))
      return Promise.resolve(1)
    })
    // Threads have no IPC send() or kill()
    Object.assign(thread, { send: undefined, kill: undefined })
    spawnedProcesses.push(thread)
    return thread
  })
  Object.defineProperty(Worker, Symbol.hasInstance, {
    value: (value: unknown) =>
      (value as FakeChildProcess | null | undefined)?.isFakeThread === true,
  })
  return { Worker }
})

// We import WorkerPool *after* the mock so `fork` is already stubbed.
import { WorkerPool, WorkerExitError } from './worker-pool'

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Get the most recently spawned fake process */
function latestProcess(): FakeChildProcess {
  return spawnedProcesses[spawnedProcesses.length - 1]
}

/** Simulate a PARENT_MESSAGE_OK reply for a CALL message */
function replyOk(
  proc: FakeChildProcess,
  requestId: number,
  result: unknown
): void {
  proc.emit('message', [PARENT_MESSAGE_OK, requestId, result])
}

/** Simulate a PARENT_MESSAGE_CLIENT_ERROR reply */
function replyClientError(
  proc: FakeChildProcess,
  requestId: number,
  errorName: string,
  errorMessage: string,
  stack?: string,
  // The child always sends an object (the thrown error's own properties)
  // when an Error was thrown.
  properties: Record<string, unknown> = {}
): void {
  proc.emit('message', [
    PARENT_MESSAGE_CLIENT_ERROR,
    requestId,
    errorName,
    errorMessage,
    stack,
    properties,
  ])
}

/** Simulate a PARENT_MESSAGE_SETUP_ERROR reply */
function replySetupError(
  proc: FakeChildProcess,
  errorName: string,
  errorMessage: string,
  stack?: string
): void {
  proc.emit('message', [
    PARENT_MESSAGE_SETUP_ERROR,
    errorName,
    errorMessage,
    stack,
  ])
}

/** Simulate a PARENT_MESSAGE_LOAD_ERROR reply (require() of the worker module threw) */
function replyLoadError(
  proc: FakeChildProcess,
  errorName: string,
  errorMessage: string,
  stack?: string
): void {
  proc.emit('message', [
    PARENT_MESSAGE_LOAD_ERROR,
    errorName,
    errorMessage,
    stack,
  ])
}

/** Simulate a PARENT_MESSAGE_READY message (worker finished booting) */
function replyReady(proc: FakeChildProcess): void {
  proc.emit('message', [PARENT_MESSAGE_READY])
}

// ---------------------------------------------------------------------------
// Tests
// ---------------------------------------------------------------------------

describe('WorkerPool', () => {
  beforeEach(() => {
    spawnedProcesses = []
    mockThreadConstructorErrors = []
    ;(
      (require('child_process') as typeof import('child_process'))
        .fork as jest.Mock
    ).mockClear()
    jest
      .mocked(
        (require('worker_threads') as typeof import('worker_threads')).Worker
      )
      .mockClear()
  })

  describe('pinned dispatch', () => {
    it('runs queued calls only on their requested slot', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 3,
        maxBootingWorkers: 2,
      })
      try {
        const left = pool.dispatch('left', [], 0)
        const right = pool.dispatch('right', [], 2)
        const [leftWorker, rightWorker] = spawnedProcesses
        replyReady(rightWorker)
        replyReady(leftWorker)

        for (const [worker, name] of [
          [leftWorker, 'left'],
          [rightWorker, 'right'],
        ] as const) {
          const calls = worker.sent.filter((m) => m[0] === CHILD_MESSAGE_CALL)
          expect(calls).toHaveLength(1)
          expect(calls[0][2]).toBe(name)
          replyOk(worker, calls[0][1] as number, name)
        }
        await expect(Promise.all([left, right])).resolves.toEqual([
          'left',
          'right',
        ])
      } finally {
        pool.shutdownNow()
      }
    })

    it.each(['load error', 'spawn error', 'repeated exit before ready'])(
      'starts another queued slot after a %s',
      async (failure) => {
        const pool = new WorkerPool({
          workerPath: '/fake/worker.js',
          maxWorkers: 3,
          maxBootingWorkers: 1,
        })
        try {
          const first = pool.dispatch('first', [], 0)
          const healthy = latestProcess()
          replyReady(healthy)
          const firstCall = healthy.sent.find(
            (m) => m[0] === CHILD_MESSAGE_CALL
          )!
          replyOk(healthy, firstCall[1] as number, 'ok')
          await first

          const failed = pool.dispatch('failed', [], 1)
          const alsoFailed = pool.dispatch('alsoFailed', [], 1)
          const waiting = pool.dispatch('waiting', [], 2)
          const failures = Promise.allSettled([failed, alsoFailed])
          void waiting.catch(() => {})
          expect(spawnedProcesses).toHaveLength(2)
          const broken = latestProcess()
          if (failure === 'load error') {
            replyLoadError(broken, 'Error', failure)
          } else if (failure === 'spawn error') {
            broken.emit('error', new Error(failure))
          } else {
            for (let i = 0; i < 3; i++) {
              latestProcess().emit('exit', 1, null)
            }
          }

          const expectedError =
            failure === 'repeated exit before ready' ? WorkerExitError : Error
          expect(await failures).toEqual([
            { status: 'rejected', reason: expect.any(expectedError) },
            { status: 'rejected', reason: expect.any(expectedError) },
          ])
          expect(spawnedProcesses).toHaveLength(
            failure === 'repeated exit before ready' ? 5 : 3
          )
          const replacement = latestProcess()
          replyReady(replacement)
          const call = replacement.sent.find(
            (m) => m[0] === CHILD_MESSAGE_CALL
          )!
          expect(call[2]).toBe('waiting')
          replyOk(replacement, call[1] as number, 'completed')
          await expect(waiting).resolves.toBe('completed')
        } finally {
          pool.shutdownNow()
        }
      }
    )

    it.each([-1, 3, 1.5])(
      'rejects invalid slot %s without spawning',
      async (slot) => {
        const pool = new WorkerPool({
          workerPath: '/fake/worker.js',
          maxWorkers: 3,
        })
        try {
          await expect(pool.dispatch('render', [], slot)).rejects.toThrow(
            'Invalid worker slot'
          )
          expect(spawnedProcesses).toHaveLength(0)
        } finally {
          pool.shutdownNow()
        }
      }
    )
  })

  // -----------------------------------------------------------------------
  // Lazy spawning
  // -----------------------------------------------------------------------
  describe('lazy spawning', () => {
    it('does not spawn any workers on construction', () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 4,
      })
      expect(spawnedProcesses).toHaveLength(0)
      expect(pool.getWorkerCount()).toBe(0)
      pool.shutdownNow()
    })

    it('spawns one worker on first dispatch', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 4,
      })
      const call = pool.dispatch('testMethod', [])
      expect(spawnedProcesses).toHaveLength(1)
      expect(pool.getWorkerCount()).toBe(1)
      pool.shutdownNow()
      await expect(call).rejects.toThrow('Worker pool closed')
    })

    it('probes existing workers by slot without replacing a worker that exits', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 4,
      })
      const render = pool.dispatch('render', [], 2)
      const [worker] = spawnedProcesses
      replyReady(worker)
      const renderCall = worker.sent.find(
        (message) => message[0] === CHILD_MESSAGE_CALL
      )!
      replyOk(worker, renderCall[1] as number, 'rendered')
      await render

      const probe = pool.probeExistingWorkers('probe', [], 1000)
      const [method, requestId, name] = worker.sent.at(-1)!
      expect([method, name]).toEqual([CHILD_MESSAGE_CALL, 'probe'])
      replyOk(worker, requestId as number, 'sample')
      await expect(probe).resolves.toEqual(new Map([[2, 'sample']]))

      const probeBeforeExit = pool.probeExistingWorkers('probe', [], 1000)
      worker.emit('exit', null, 'SIGKILL')
      await expect(probeBeforeExit).resolves.toEqual(new Map())
      expect(spawnedProcesses).toHaveLength(1)
      pool.shutdownNow()
    })

    it('probes a spare worker still booting after analysis finishes', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 4,
      })
      try {
        const first = pool.dispatch('analyzeFirst', [])
        const ready = latestProcess()
        replyReady(ready)
        const second = pool.dispatch('analyzeSecond', [])
        // The second call starts a worker, but the first worker frees up and
        // accepts it before the spare announces readiness.
        const booting = latestProcess()
        expect(spawnedProcesses.length).toBe(2)
        for (const method of ['analyzeFirst', 'analyzeSecond']) {
          const call = ready.sent.find(
            (m) => m[0] === CHILD_MESSAGE_CALL && m[2] === method
          )!
          replyOk(ready, call[1] as number, method)
        }
        await Promise.all([first, second])

        const probe = pool.probeExistingWorkers('probe', [], 1000)
        expect(
          booting.sent.filter((m) => m[0] === CHILD_MESSAGE_CALL)
        ).toHaveLength(0)
        const readyCall = ready.sent.at(-1)!
        expect(readyCall[2]).toBe('probe')
        replyOk(ready, readyCall[1] as number, 'ready sample')
        replyReady(booting)
        const bootingCall = booting.sent.at(-1)!
        expect(bootingCall[2]).toBe('probe')
        replyOk(booting, bootingCall[1] as number, 'booted sample')
        await expect(probe).resolves.toEqual(
          new Map([
            [0, 'ready sample'],
            [1, 'booted sample'],
          ])
        )
        expect(spawnedProcesses.length).toBe(2)
      } finally {
        pool.shutdownNow()
      }
    })

    it('keeps other samples when a live worker rejects its probe', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 2,
        maxBootingWorkers: 2,
      })
      try {
        const analysis = [
          pool.dispatch('analyze', [], 0),
          pool.dispatch('analyze', [], 1),
        ]
        const [first, second] = spawnedProcesses
        for (const worker of spawnedProcesses) {
          replyReady(worker)
          replyOk(worker, worker.sent.at(-1)![1] as number, 'done')
        }
        await Promise.all(analysis)

        const probe = pool.probeExistingWorkers('probe', [], 1000)
        replyClientError(
          first,
          first.sent.at(-1)![1] as number,
          'Error',
          'probe failed'
        )
        replyOk(second, second.sent.at(-1)![1] as number, 'sample')
        await expect(probe).resolves.toEqual(
          new Map([
            [0, undefined],
            [1, 'sample'],
          ])
        )
        expect(spawnedProcesses.length).toBe(2)
      } finally {
        pool.shutdownNow()
      }
    })

    it('reports workers that miss the probe deadline and releases probe capacity', async () => {
      jest.useFakeTimers()
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 3,
      })
      try {
        const render = pool.dispatch('render', [], 0)
        const ready = latestProcess()
        replyReady(ready)
        const renderCall = ready.sent.at(-1)!
        replyOk(ready, renderCall[1] as number, 'rendered')
        await render

        const queuedRender = pool.dispatch('queuedRender', [], 1)
        void queuedRender.catch(() => {})
        const booting = latestProcess()
        const probe = pool.probeExistingWorkers('probe', [], 250)
        const probeCall = ready.sent.at(-1)!
        expect(probeCall[2]).toBe('probe')
        await jest.advanceTimersByTimeAsync(250)
        await expect(probe).resolves.toEqual(
          new Map([
            [0, undefined],
            [1, undefined],
          ])
        )
        expect(spawnedProcesses.length).toBe(2)

        // Both workers accept ordinary work, including a worker whose probe
        // has already been abandoned.
        const followup = pool.dispatch('followup', [], 0)
        void followup.catch(() => {})
        const followupCall = ready.sent.at(-1)!
        expect(followupCall[2]).toBe('followup')
        replyOk(ready, probeCall[1] as number, 'late sample')
        replyOk(ready, followupCall[1] as number, 'done')
        await expect(followup).resolves.toBe('done')
        replyReady(booting)
        const bootingCalls = booting.sent.filter(
          (m) => m[0] === CHILD_MESSAGE_CALL
        )
        expect(bootingCalls.map((call) => call[2])).toEqual(['queuedRender'])
        replyOk(booting, bootingCalls[0][1] as number, 'done')
        await expect(queuedRender).resolves.toBe('done')
        expect(spawnedProcesses.length).toBe(2)
      } finally {
        pool.shutdownNow()
        jest.useRealTimers()
      }
    })

    it('reuses existing worker when it has capacity', () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 4,
        concurrencyPerWorker: 3,
      })
      pool.dispatch('a', [])
      pool.dispatch('b', [])
      pool.dispatch('c', [])
      expect(spawnedProcesses).toHaveLength(1)
      expect(pool.getWorkerCount()).toBe(1)
      pool.shutdownNow()
    })

    it('spawns additional workers when existing ones are at concurrency limit', () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 3,
        maxBootingWorkers: 3,
        concurrencyPerWorker: 1,
      })
      pool.dispatch('a', [])
      pool.dispatch('b', [])
      pool.dispatch('c', [])
      expect(spawnedProcesses).toHaveLength(3)
      expect(pool.getWorkerCount()).toBe(3)
      pool.shutdownNow()
    })

    it('does not spawn more workers than maxWorkers', () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 2,
        maxBootingWorkers: 2,
        concurrencyPerWorker: 1,
      })
      pool.dispatch('a', [])
      pool.dispatch('b', [])
      pool.dispatch('c', []) // this one should be queued
      pool.dispatch('d', []) // this one too
      expect(spawnedProcesses).toHaveLength(2)
      expect(pool.getWorkerCount()).toBe(2)
      pool.shutdownNow()
    })
  })

  // -----------------------------------------------------------------------
  // INITIALIZE message
  // -----------------------------------------------------------------------
  describe('initialization', () => {
    it('sends INITIALIZE message with workerPath and setupArgs', () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        setupArgs: ['arg1', 'arg2'],
      })
      pool.dispatch('test', [])
      const proc = latestProcess()
      const initMsg = proc.sent.find(
        (msg) => msg[0] === CHILD_MESSAGE_INITIALIZE
      )
      expect(initMsg).toBeDefined()
      expect(initMsg![1]).toBe('/fake/worker.js')
      expect(initMsg![2]).toEqual(['arg1', 'arg2'])
      pool.shutdownNow()
    })

    it('sends INITIALIZE before any CALL messages', () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
      })
      pool.dispatch('myMethod', ['x'])
      const proc = latestProcess()
      expect(proc.sent[0][0]).toBe(CHILD_MESSAGE_INITIALIZE)
      // CALL is only sent after the worker is ready
      expect(proc.sent).toHaveLength(1)
      replyReady(proc)
      expect(proc.sent[1][0]).toBe(CHILD_MESSAGE_CALL)
      pool.shutdownNow()
    })
  })

  // -----------------------------------------------------------------------
  // Dispatch and message handling
  // -----------------------------------------------------------------------
  describe('dispatch and message handling', () => {
    it('resolves when child sends OK', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
      })
      const promise = pool.dispatch('compute', [1, 2])
      const proc = latestProcess()
      replyReady(proc)
      // The CALL message has a requestId at index 1
      const callMsg = proc.sent.find((m) => m[0] === CHILD_MESSAGE_CALL)!
      const requestId = callMsg[1] as number

      replyOk(proc, requestId, 42)
      await expect(promise).resolves.toBe(42)
      pool.shutdownNow()
    })

    it('rejects when child sends CLIENT_ERROR', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
      })
      const promise = pool.dispatch('fail', [])
      const proc = latestProcess()
      replyReady(proc)
      const callMsg = proc.sent.find((m) => m[0] === CHILD_MESSAGE_CALL)!
      const requestId = callMsg[1] as number

      replyClientError(proc, requestId, 'TypeError', 'bad type')
      await expect(promise).rejects.toThrow('bad type')
      pool.shutdownNow()
    })

    it('reconstructs error with properties from CLIENT_ERROR', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
      })
      const promise = pool.dispatch('fail', [])
      const proc = latestProcess()
      replyReady(proc)
      const callMsg = proc.sent.find((m) => m[0] === CHILD_MESSAGE_CALL)!
      const requestId = callMsg[1] as number

      replyClientError(proc, requestId, 'Error', 'oops', 'stack', {
        code: 'CUSTOM_CODE',
      })
      try {
        await promise
        throw new Error('should have thrown')
      } catch (err: any) {
        expect(err.message).toBe('oops')
        expect(err.code).toBe('CUSTOM_CODE')
        expect(err.type).toBe('Error')
      }
      pool.shutdownNow()
    })

    it('dispatches queued tasks after SETUP_ERROR clears booting', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        concurrencyPerWorker: 3,
      })
      const p1 = pool.dispatch('a', [])
      const p2 = pool.dispatch('b', [])
      const p3 = pool.dispatch('c', [])
      const proc = latestProcess()

      // Tasks are queued while the worker is booting — no active requests
      expect(proc.sent.filter((m) => m[0] === CHILD_MESSAGE_CALL)).toHaveLength(
        0
      )

      // Setup error clears booting, drains queue to the (now available) worker
      replySetupError(proc, 'Error', 'setup failed')

      // Queued tasks are now dispatched since the worker is available
      const callMessages = proc.sent.filter((m) => m[0] === CHILD_MESSAGE_CALL)
      expect(callMessages).toHaveLength(3)

      // Resolve them
      replyOk(proc, callMessages[0][1] as number, 'ra')
      replyOk(proc, callMessages[1][1] as number, 'rb')
      replyOk(proc, callMessages[2][1] as number, 'rc')
      await expect(p1).resolves.toBe('ra')
      await expect(p2).resolves.toBe('rb')
      await expect(p3).resolves.toBe('rc')
      pool.shutdownNow()
    })

    it('accepts new work and READY after setup error on same worker', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        concurrencyPerWorker: 1,
      })

      // First dispatch triggers worker spawn; task is queued (worker booting)
      const p1 = pool.dispatch('a', [])
      const proc = latestProcess()

      // Setup error clears booting, drains queue — task 'a' sent to worker
      replySetupError(proc, 'Error', 'setup failed')
      let callMsgs = proc.sent.filter((m) => m[0] === CHILD_MESSAGE_CALL)
      expect(callMsgs).toHaveLength(1)
      expect(callMsgs[0][2]).toBe('a')

      // Complete 'a' and resolve
      replyOk(proc, callMsgs[0][1] as number, 'result-a')
      await expect(p1).resolves.toBe('result-a')

      // Worker is still in the pool (booting=false, ending=false, no active requests).
      // No new process should be spawned — the existing one is reused.
      expect(spawnedProcesses).toHaveLength(1)

      // Second dispatch goes to the same (only) worker directly (not booting)
      const p2 = pool.dispatch('b', [])
      expect(spawnedProcesses).toHaveLength(1) // still no new process

      callMsgs = proc.sent.filter((m) => m[0] === CHILD_MESSAGE_CALL)
      expect(callMsgs).toHaveLength(2)
      expect(callMsgs[1][2]).toBe('b')
      const requestId = callMsgs[1][1] as number

      replyOk(proc, requestId, 'result-b')
      await expect(p2).resolves.toBe('result-b')

      pool.shutdownNow()
    })

    describe('module load errors', () => {
      it('rejects queued tasks with the load error and removes the worker', async () => {
        const onWorkerExit = jest.fn()
        const pool = new WorkerPool({
          workerPath: '/fake/worker.js',
          maxWorkers: 1,
          onWorkerExit,
        })
        const p1 = pool.dispatch('a', [])
        const p2 = pool.dispatch('b', [])
        const proc = latestProcess()

        replyLoadError(proc, 'SyntaxError', 'Unexpected token', 'STACK')

        for (const p of [p1, p2]) {
          const err = await p.then(
            () => {
              throw new Error('expected rejection')
            },
            (e) => e
          )
          expect(err.message).toBe(
            'Error when loading worker module: Unexpected token'
          )
          expect(err.type).toBe('SyntaxError')
          expect(err.stack).toBe('STACK')
        }

        // No CALL was ever sent to the broken worker, and it was killed
        expect(
          proc.sent.filter((m) => m[0] === CHILD_MESSAGE_CALL)
        ).toHaveLength(0)
        expect(proc.killed).toBe(true)
        expect(pool.getWorkerCount()).toBe(0)

        // Its exit is expected, so it is neither reported nor respawned
        proc.emit('exit', null, 'SIGKILL')
        expect(onWorkerExit).not.toHaveBeenCalled()
        expect(spawnedProcesses).toHaveLength(1)
        pool.shutdownNow()
      })

      it('keeps queued tasks while another worker can still run them', async () => {
        const pool = new WorkerPool({
          workerPath: '/fake/worker.js',
          maxWorkers: 2,
          maxBootingWorkers: 2,
        })
        const p1 = pool.dispatch('a', [1])
        const p2 = pool.dispatch('a', [2])
        expect(spawnedProcesses).toHaveLength(2)
        const [broken, healthy] = spawnedProcesses

        replyLoadError(broken, 'Error', 'boom')
        expect(pool.getWorkerCount()).toBe(1)

        // The remaining worker picks up both queued tasks once it is ready
        replyReady(healthy)
        const calls = healthy.sent.filter((m) => m[0] === CHILD_MESSAGE_CALL)
        expect(calls).toHaveLength(1)
        replyOk(healthy, calls[0][1] as number, 'first')
        await expect(p1).resolves.toBe('first')
        const second = healthy.sent.filter(
          (m) => m[0] === CHILD_MESSAGE_CALL
        )[1]
        replyOk(healthy, second[1] as number, 'second')
        await expect(p2).resolves.toBe('second')
        pool.shutdownNow()
      })

      it('rejects queued tasks once the last worker fails to load', async () => {
        const pool = new WorkerPool({
          workerPath: '/fake/worker.js',
          maxWorkers: 4,
          maxBootingWorkers: 4,
        })
        const promises = [1, 2, 3].map((i) => pool.dispatch('a', [i]))
        expect(spawnedProcesses).toHaveLength(3)

        for (const proc of spawnedProcesses.slice(0, 2)) {
          replyLoadError(proc, 'Error', 'boom')
        }
        // One worker is still booting, so nothing is rejected yet
        expect(pool.getWorkerCount()).toBe(1)

        replyLoadError(spawnedProcesses[2], 'Error', 'boom')
        for (const p of promises) {
          await expect(p).rejects.toThrow(
            'Error when loading worker module: boom'
          )
        }
        pool.shutdownNow()
      })

      it('spawns a fresh worker for the next dispatch', async () => {
        const pool = new WorkerPool({
          workerPath: '/fake/worker.js',
          maxWorkers: 1,
        })
        const p1 = pool.dispatch('a', [])
        replyLoadError(latestProcess(), 'Error', 'boom')
        await expect(p1).rejects.toThrow('boom')

        const p2 = pool.dispatch('b', [])
        expect(spawnedProcesses).toHaveLength(2)
        const proc = latestProcess()
        replyReady(proc)
        const call = proc.sent.find((m) => m[0] === CHILD_MESSAGE_CALL)!
        replyOk(proc, call[1] as number, 'ok')
        await expect(p2).resolves.toBe('ok')
        pool.shutdownNow()
      })

      it('rejects active and queued requests with the load error', async () => {
        const onWorkerExit = jest.fn()
        const pool = new WorkerPool({
          workerPath: '/fake/worker.js',
          maxWorkers: 1,
          onWorkerExit,
        })
        const active = pool.dispatch('a', [])
        const proc = latestProcess()
        replyReady(proc)
        expect(
          proc.sent.filter((m) => m[0] === CHILD_MESSAGE_CALL)
        ).toHaveLength(1)
        const queued = pool.dispatch('b', [])

        replyLoadError(proc, 'Error', 'boom', 'STACK')

        for (const p of [active, queued]) {
          await expect(p).rejects.toThrow(
            'Error when loading worker module: boom'
          )
        }
        expect(proc.killed).toBe(true)
        expect(pool.getWorkerCount()).toBe(0)
        proc.emit('exit', null, 'SIGKILL')
        expect(onWorkerExit).not.toHaveBeenCalled()
        pool.shutdownNow()
      })
    })

    it('dispatches correct method and args', () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
      })
      pool.dispatch('myMethod', ['hello', 123, true])
      const proc = latestProcess()
      replyReady(proc)
      const callMsg = proc.sent.find((m) => m[0] === CHILD_MESSAGE_CALL)!
      expect(callMsg[2]).toBe('myMethod')
      expect(callMsg[3]).toEqual(['hello', 123, true])
      pool.shutdownNow()
    })

    it('uses unique request IDs for each dispatch', () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        concurrencyPerWorker: 5,
      })
      pool.dispatch('a', [])
      pool.dispatch('b', [])
      pool.dispatch('c', [])

      const proc = latestProcess()
      replyReady(proc)
      const callMessages = proc.sent.filter((m) => m[0] === CHILD_MESSAGE_CALL)
      const ids = callMessages.map((m) => m[1])
      expect(new Set(ids).size).toBe(3)
      pool.shutdownNow()
    })
  })

  // -----------------------------------------------------------------------
  // Task queuing and dequeuing
  // -----------------------------------------------------------------------
  describe('task queuing', () => {
    it('queues tasks when all workers are at capacity', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        concurrencyPerWorker: 1,
      })
      const p1 = pool.dispatch('first', [])
      const p2 = pool.dispatch('second', []) // should be queued

      const proc = latestProcess()
      replyReady(proc)
      // Only one CALL should have been sent
      const callMessages = proc.sent.filter((m) => m[0] === CHILD_MESSAGE_CALL)
      expect(callMessages).toHaveLength(1)
      expect(callMessages[0][2]).toBe('first')

      // Complete the first task
      replyOk(proc, callMessages[0][1] as number, 'result1')
      await expect(p1).resolves.toBe('result1')

      // The second task should now have been dispatched
      const callMessages2 = proc.sent.filter((m) => m[0] === CHILD_MESSAGE_CALL)
      expect(callMessages2).toHaveLength(2)
      expect(callMessages2[1][2]).toBe('second')

      replyOk(proc, callMessages2[1][1] as number, 'result2')
      await expect(p2).resolves.toBe('result2')
      pool.shutdownNow()
    })

    it('dequeues tasks in FIFO order', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        concurrencyPerWorker: 1,
      })
      const results: string[] = []

      const p1 = pool.dispatch('first', []).then((r) => {
        results.push(r as string)
        return r
      })
      const p2 = pool.dispatch('second', []).then((r) => {
        results.push(r as string)
        return r
      })
      const p3 = pool.dispatch('third', []).then((r) => {
        results.push(r as string)
        return r
      })

      const proc = latestProcess()
      replyReady(proc)

      // Resolve first
      let calls = proc.sent.filter((m) => m[0] === CHILD_MESSAGE_CALL)
      replyOk(proc, calls[0][1] as number, 'r1')
      await p1

      // Resolve second (dequeued in order)
      calls = proc.sent.filter((m) => m[0] === CHILD_MESSAGE_CALL)
      replyOk(proc, calls[1][1] as number, 'r2')
      await p2

      // Resolve third
      calls = proc.sent.filter((m) => m[0] === CHILD_MESSAGE_CALL)
      replyOk(proc, calls[2][1] as number, 'r3')
      await p3

      expect(results).toEqual(['r1', 'r2', 'r3'])
      pool.shutdownNow()
    })
  })

  // -----------------------------------------------------------------------
  // Concurrency per worker
  // -----------------------------------------------------------------------
  describe('concurrency per worker', () => {
    it('allows multiple concurrent calls to the same worker', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        concurrencyPerWorker: 3,
      })
      const p1 = pool.dispatch('a', [])
      const p2 = pool.dispatch('b', [])
      const p3 = pool.dispatch('c', [])

      const proc = latestProcess()
      replyReady(proc)
      // All 3 calls should be sent to the same (and only) worker
      const callMessages = proc.sent.filter((m) => m[0] === CHILD_MESSAGE_CALL)
      expect(callMessages).toHaveLength(3)
      expect(spawnedProcesses).toHaveLength(1)

      // Resolve them in any order
      replyOk(proc, callMessages[1][1] as number, 'b-result')
      replyOk(proc, callMessages[0][1] as number, 'a-result')
      replyOk(proc, callMessages[2][1] as number, 'c-result')

      await expect(p1).resolves.toBe('a-result')
      await expect(p2).resolves.toBe('b-result')
      await expect(p3).resolves.toBe('c-result')
      pool.shutdownNow()
    })

    it('queues when concurrency limit is reached', () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        concurrencyPerWorker: 2,
      })
      pool.dispatch('a', [])
      pool.dispatch('b', [])
      pool.dispatch('c', []) // should be queued

      const proc = latestProcess()
      replyReady(proc)
      const callMessages = proc.sent.filter((m) => m[0] === CHILD_MESSAGE_CALL)
      expect(callMessages).toHaveLength(2)
      pool.shutdownNow()
    })
  })

  // -----------------------------------------------------------------------
  // Custom messages
  // -----------------------------------------------------------------------
  describe('custom messages', () => {
    it('calls onCustomMessage when child sends PARENT_MESSAGE_CUSTOM', () => {
      const onCustomMessage = jest.fn()
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        onCustomMessage,
      })
      pool.dispatch('test', [])
      const proc = latestProcess()

      proc.emit('message', [PARENT_MESSAGE_CUSTOM, { type: 'activity' }])
      expect(onCustomMessage).toHaveBeenCalledWith({ type: 'activity' })
      pool.shutdownNow()
    })
  })

  // -----------------------------------------------------------------------
  // shutdown() and shutdownNow()
  // -----------------------------------------------------------------------
  describe('shutdown()', () => {
    it('rejects new dispatches after shutdown() is called', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
      })
      const endPromise = pool.shutdown()
      await expect(pool.dispatch('test', [])).rejects.toThrow(
        'Worker pool is ending'
      )
      await endPromise
    })

    it('sends END message to workers', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
      })
      // Spawn a worker first
      const p = pool.dispatch('test', [])
      const proc = latestProcess()
      replyReady(proc)
      const callMsg = proc.sent.find((m) => m[0] === CHILD_MESSAGE_CALL)!
      replyOk(proc, callMsg[1] as number, 'done')
      await p

      const endPromise = pool.shutdown()
      // Worker should receive END message
      const endMsg = proc.sent.find((m) => m[0] === CHILD_MESSAGE_END)
      expect(endMsg).toBeDefined()

      // Simulate process exit
      proc.emit('exit', 0, null)
      const result = await endPromise
      expect(result).toEqual({ forceExited: false })
    })

    it('returns forceExited:false when no workers are running', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
      })
      const result = await pool.shutdown()
      expect(result).toEqual({ forceExited: false })
    })

    it('rejects queued tasks when pool shuts down', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        concurrencyPerWorker: 1,
      })
      pool.dispatch('first', []) // occupies the worker
      const queuedPromise = pool.dispatch('second', []) // queued

      const proc = latestProcess()
      // End the pool before resolving the first task
      const endPromise = pool.shutdown()
      proc.emit('exit', 0, null)
      await endPromise

      await expect(queuedPromise).rejects.toThrow(
        'Worker pool ended before task could be processed'
      )
    })

    describe('force-exit delay', () => {
      const originalCpuProf = process.env.NEXT_CPU_PROF

      beforeEach(() => {
        // Keep the real nextTick so worker stdio 'end' events (which
        // shutdown() waits for) still fire.
        jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask'] })
      })

      afterEach(() => {
        jest.useRealTimers()
        if (originalCpuProf === undefined) {
          delete process.env.NEXT_CPU_PROF
        } else {
          process.env.NEXT_CPU_PROF = originalCpuProf
        }
      })

      async function startIdleWorker(pool: WorkerPool) {
        const p = pool.dispatch('test', [])
        const proc = latestProcess()
        replyReady(proc)
        const callMsg = proc.sent.find((m) => m[0] === CHILD_MESSAGE_CALL)!
        replyOk(proc, callMsg[1] as number, 'done')
        await p
        // Exit synchronously on kill so these tests never wait on a macrotask
        // (FakeChildProcess.kill() exits via setImmediate, which is faked here).
        proc.kill = (signal?: string) => {
          proc.killed = true
          proc.emit('exit', null, signal ?? null)
          return true
        }
        return proc
      }

      it('force-kills a worker that ignores END after 5s', async () => {
        delete process.env.NEXT_CPU_PROF
        const pool = new WorkerPool({
          workerPath: '/fake/worker.js',
          maxWorkers: 1,
        })
        const proc = await startIdleWorker(pool)

        const endPromise = pool.shutdown()
        jest.advanceTimersByTime(4999)
        expect(proc.killed).toBe(false)
        jest.advanceTimersByTime(1)
        expect(proc.killed).toBe(true)
        expect(await endPromise).toEqual({ forceExited: true })
      })

      it('waits up to 60s before force-killing when CPU profiling is enabled', async () => {
        // Workers write their CPU profile while exiting, which can take a while
        // for large profiles.
        process.env.NEXT_CPU_PROF = '1'
        const pool = new WorkerPool({
          workerPath: '/fake/worker.js',
          maxWorkers: 1,
        })
        const proc = await startIdleWorker(pool)

        const endPromise = pool.shutdown()
        jest.advanceTimersByTime(59_999)
        expect(proc.killed).toBe(false)
        jest.advanceTimersByTime(1)
        expect(proc.killed).toBe(true)
        expect(await endPromise).toEqual({ forceExited: true })
      })

      it('does not force-kill a profiling worker that exits on its own', async () => {
        process.env.NEXT_CPU_PROF = '1'
        const pool = new WorkerPool({
          workerPath: '/fake/worker.js',
          maxWorkers: 1,
        })
        const proc = await startIdleWorker(pool)

        const endPromise = pool.shutdown()
        jest.advanceTimersByTime(10_000)
        proc.emit('exit', 0, null)
        expect(await endPromise).toEqual({ forceExited: false })
        expect(proc.killed).toBe(false)
        jest.advanceTimersByTime(60_000)
        expect(proc.killed).toBe(false)
      })
    })
  })

  describe('shutdownNow()', () => {
    it('rejects new dispatches after shutdownNow()', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
      })
      pool.shutdownNow()
      await expect(pool.dispatch('test', [])).rejects.toThrow(
        'Worker pool is ending'
      )
    })

    it('rejects in-flight requests', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
      })
      const promise = pool.dispatch('test', [])
      pool.shutdownNow()
      await expect(promise).rejects.toThrow('Worker pool closed')
    })

    it('kills all worker processes', () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 2,
        maxBootingWorkers: 2,
      })
      pool.dispatch('a', [])
      pool.dispatch('b', [])
      expect(spawnedProcesses).toHaveLength(2)

      pool.shutdownNow()
      expect(spawnedProcesses[0].killed).toBe(true)
      expect(spawnedProcesses[1].killed).toBe(true)
    })
  })

  // -----------------------------------------------------------------------
  // Worker exit handling
  // -----------------------------------------------------------------------
  describe('unexpected worker exit', () => {
    it('calls onWorkerExit callback', () => {
      const onWorkerExit = jest.fn()
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        onWorkerExit,
      })
      pool.dispatch('test', [])
      const proc = latestProcess()

      // Simulate unexpected exit
      proc.emit('exit', 1, null)

      expect(onWorkerExit).toHaveBeenCalledWith(1, null)
      pool.shutdownNow()
    })

    it('rejects in-flight requests with WorkerExitError on unexpected exit', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
      })
      const promise = pool.dispatch('test', [])
      const proc = latestProcess()

      // Worker must be ready and have the task in-flight for WorkerExitError
      replyReady(proc)
      proc.emit('exit', 1, null)

      await expect(promise).rejects.toThrow(
        'Worker exited with code: 1 and signal: null'
      )
      try {
        await promise
      } catch (err) {
        expect(err).toBeInstanceOf(WorkerExitError)
        expect((err as WorkerExitError).code).toBe(1)
        expect((err as WorkerExitError).signal).toBeNull()
      }
      pool.shutdownNow()
    })

    it('does not call onWorkerExit during graceful shutdown', async () => {
      const onWorkerExit = jest.fn()
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        onWorkerExit,
      })
      pool.dispatch('test', [])
      const proc = latestProcess()
      replyReady(proc)
      const callMsg = proc.sent.find((m) => m[0] === CHILD_MESSAGE_CALL)!
      replyOk(proc, callMsg[1] as number, 'ok')

      const endPromise = pool.shutdown()
      proc.emit('exit', 0, null)
      await endPromise

      expect(onWorkerExit).not.toHaveBeenCalled()
    })
  })

  // -----------------------------------------------------------------------
  // Stdout / stderr piping
  // -----------------------------------------------------------------------
  describe('stdout and stderr', () => {
    it('pipes worker stdout to pool stdout', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
      })
      pool.dispatch('test', [])
      const proc = latestProcess()

      const dataPromise = new Promise<string>((resolve) => {
        pool.getStdout().on('data', (chunk: Buffer) => {
          resolve(chunk.toString())
        })
      })

      proc.stdout.write('hello from worker')
      const result = await dataPromise
      expect(result).toBe('hello from worker')
      pool.shutdownNow()
    })

    it('pipes worker stderr to pool stderr', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
      })
      pool.dispatch('test', [])
      const proc = latestProcess()

      const dataPromise = new Promise<string>((resolve) => {
        pool.getStderr().on('data', (chunk: Buffer) => {
          resolve(chunk.toString())
        })
      })

      proc.stderr.write('error output')
      const result = await dataPromise
      expect(result).toBe('error output')
      pool.shutdownNow()
    })

    describe('shutdown() output drain', () => {
      const originalCpuProf = process.env.NEXT_CPU_PROF

      beforeEach(() => {
        delete process.env.NEXT_CPU_PROF
        // Fake timers (including setImmediate) so these tests never yield to a
        // macrotask; streams still deliver via the real process.nextTick.
        jest.useFakeTimers({ doNotFake: ['nextTick', 'queueMicrotask'] })
      })

      afterEach(() => {
        jest.useRealTimers()
        if (originalCpuProf === undefined) {
          delete process.env.NEXT_CPU_PROF
        } else {
          process.env.NEXT_CPU_PROF = originalCpuProf
        }
      })

      const flushTicks = async () => {
        for (let i = 0; i < 20; i++) {
          await new Promise<void>((resolve) => process.nextTick(resolve))
        }
      }

      async function startIdleWorker(pool: WorkerPool) {
        const p = pool.dispatch('test', [])
        const proc = latestProcess()
        replyReady(proc)
        const callMsg = proc.sent.find((m) => m[0] === CHILD_MESSAGE_CALL)!
        replyOk(proc, callMsg[1] as number, 'done')
        await p
        return proc
      }

      it('forwards output a worker writes after exit, until its streams end', async () => {
        const pool = new WorkerPool({
          workerPath: '/fake/worker.js',
          maxWorkers: 1,
        })
        const proc = await startIdleWorker(pool)
        proc.keepStdioOpenOnExit = true
        const stderrChunks: string[] = []
        pool
          .getStderr()
          .on('data', (c: Buffer) => stderrChunks.push(c.toString()))
        const stdoutChunks: string[] = []
        pool
          .getStdout()
          .on('data', (c: Buffer) => stdoutChunks.push(c.toString()))

        let resolved = false
        const endPromise = pool.shutdown().then((r) => {
          resolved = true
          return r
        })
        // 'exit' can fire before the child's last stdio chunks are read.
        proc.emit('exit', 0, null)
        await flushTicks()
        expect(resolved).toBe(false)

        proc.stderr.write('final diagnostic')
        proc.stdout.write('final log')
        proc.stderr.end()
        proc.stdout.end()

        expect(await endPromise).toEqual({ forceExited: false })
        await flushTicks()
        expect(stderrChunks.join('')).toBe('final diagnostic')
        expect(stdoutChunks.join('')).toBe('final log')
        expect(pool.getStderr().writableEnded).toBe(true)
        expect(pool.getStdout().writableEnded).toBe(true)
      })

      it('stops waiting for output after the force-exit delay', async () => {
        const pool = new WorkerPool({
          workerPath: '/fake/worker.js',
          maxWorkers: 1,
        })
        const proc = await startIdleWorker(pool)
        proc.keepStdioOpenOnExit = true
        // Child stdio pipes are sockets; the open one must be unref'd.
        const unrefStderr = jest.fn()
        Object.assign(proc.stderr, { unref: unrefStderr })
        const stderrChunks: string[] = []
        pool
          .getStderr()
          .on('data', (c: Buffer) => stderrChunks.push(c.toString()))
        const errors: Error[] = []
        pool.getStderr().on('error', (e) => errors.push(e))

        let resolved = false
        const endPromise = pool.shutdown().then((r) => {
          resolved = true
          return r
        })
        // The worker exits, but something (e.g. a grandchild process that
        // inherited the pipe) keeps its stderr open.
        proc.emit('exit', 0, null)
        await flushTicks()
        jest.advanceTimersByTime(4999)
        await flushTicks()
        expect(resolved).toBe(false)

        jest.advanceTimersByTime(1)
        expect(await endPromise).toEqual({ forceExited: false })
        expect(pool.getStderr().writableEnded).toBe(true)
        // The still-open pipe doesn't keep the parent process alive.
        expect(unrefStderr).toHaveBeenCalled()

        // Output after the cutoff is dropped without a write-after-end error.
        proc.stderr.write('too late')
        await flushTicks()
        expect(stderrChunks.join('')).toBe('')
        expect(errors).toEqual([])
      })
    })
  })

  // -----------------------------------------------------------------------
  // Dynamic scaling
  // -----------------------------------------------------------------------
  describe('dynamic scaling', () => {
    it('scales from 0 to maxWorkers as jobs arrive', () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 3,
        maxBootingWorkers: 3,
        concurrencyPerWorker: 1,
      })

      expect(pool.getWorkerCount()).toBe(0)

      pool.dispatch('a', [])
      expect(pool.getWorkerCount()).toBe(1)

      pool.dispatch('b', [])
      expect(pool.getWorkerCount()).toBe(2)

      pool.dispatch('c', [])
      expect(pool.getWorkerCount()).toBe(3)

      // Fourth job gets queued, no new worker
      pool.dispatch('d', [])
      expect(pool.getWorkerCount()).toBe(3)

      pool.shutdownNow()
    })

    it('dequeues tasks to freed worker after task completion', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        concurrencyPerWorker: 1,
      })

      const p1 = pool.dispatch('first', [])
      pool.dispatch('second', []) // queued

      const proc = latestProcess()
      replyReady(proc)
      let calls = proc.sent.filter((m) => m[0] === CHILD_MESSAGE_CALL)
      expect(calls).toHaveLength(1)

      // Complete first task
      replyOk(proc, calls[0][1] as number, 'r1')
      await p1

      // Second task should now be dispatched
      calls = proc.sent.filter((m) => m[0] === CHILD_MESSAGE_CALL)
      expect(calls).toHaveLength(2)
      expect(calls[1][2]).toBe('second')
      pool.shutdownNow()
    })
  })

  // -----------------------------------------------------------------------
  // Fork options
  // -----------------------------------------------------------------------
  describe('fork options', () => {
    it('passes env and execArgv to forked processes', () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        forkOptions: {
          env: { MY_VAR: 'hello' },
          execArgv: ['--max-old-space-size=512'],
        },
      })
      pool.dispatch('test', [])

      const forkMock = (
        require('child_process') as typeof import('child_process')
      ).fork as jest.Mock
      const callArgs = forkMock.mock.calls[0]
      // fork(path, args, options)
      const options = callArgs[2]
      expect(options.env.MY_VAR).toBe('hello')
      expect(options.execArgv).toEqual(['--max-old-space-size=512'])
      pool.shutdownNow()
    })

    it('never passes the OOM killer opt-in on from the parent environment', () => {
      const original = process.env.__NEXT_WORKER_OOM_SCORE_ADJ
      process.env.__NEXT_WORKER_OOM_SCORE_ADJ = '1'
      const forkMock = (
        require('child_process') as typeof import('child_process')
      ).fork as jest.Mock
      const forkedEnv = (forkOptions?: { env: Record<string, string> }) => {
        const pool = new WorkerPool({
          workerPath: '/fake/worker.js',
          maxWorkers: 1,
          forkOptions,
        })
        pool.dispatch('test', [])
        pool.shutdownNow()
        return forkMock.mock.calls.at(-1)[2].env
      }
      try {
        // Node leaves undefined values out of the child's environment.
        expect(forkedEnv().__NEXT_WORKER_OOM_SCORE_ADJ).toBeUndefined()
        expect(
          forkedEnv({ env: { MY_VAR: 'x' } }).__NEXT_WORKER_OOM_SCORE_ADJ
        ).toBeUndefined()
        // Only the pool's own forkOptions.env opts in, or out.
        expect(
          forkedEnv({ env: { __NEXT_WORKER_OOM_SCORE_ADJ: '1' } })
            .__NEXT_WORKER_OOM_SCORE_ADJ
        ).toBe('1')
        expect(
          forkedEnv({ env: { __NEXT_WORKER_OOM_SCORE_ADJ: '0' } })
            .__NEXT_WORKER_OOM_SCORE_ADJ
        ).toBe('0')
      } finally {
        if (original === undefined) {
          delete process.env.__NEXT_WORKER_OOM_SCORE_ADJ
        } else {
          process.env.__NEXT_WORKER_OOM_SCORE_ADJ = original
        }
      }
    })
  })

  // -----------------------------------------------------------------------
  // worker_threads handle
  // -----------------------------------------------------------------------
  describe('worker_threads', () => {
    const threadMock = () =>
      jest.mocked(
        (require('worker_threads') as typeof import('worker_threads')).Worker
      )
    const invalidExecArgv = (flags: string) =>
      Object.assign(
        new Error(`Initiated Worker with invalid execArgv flags: ${flags}`),
        { code: 'ERR_WORKER_INVALID_EXEC_ARGV' }
      )
    const withExecArgv = async (execArgv: string[], fn: () => unknown) => {
      const original = process.execArgv
      process.execArgv = execArgv
      try {
        await fn()
      } finally {
        process.execArgv = original
      }
    }

    it('treats an uncaught thread error as a crash once the thread exits', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        enableWorkerThreads: true,
      })
      // Only wait for microtasks here: other tests in this file leave
      // dispatches rejected by shutdownNow() unhandled, which a macrotask wait
      // would report as failures of this test.
      const write = jest.spyOn(pool.getStderr(), 'write')
      const promise = pool.dispatch('doWork', [])
      const thread = latestProcess()
      replyReady(thread)

      thread.emit('error', new Error('stray async error'))
      // Not rejected by the 'error' itself; the exit that follows decides.
      const settled = jest.fn()
      promise.then(settled, settled)
      await Promise.resolve()
      expect(settled).not.toHaveBeenCalled()
      expect(write).toHaveBeenCalledTimes(1)
      expect(String(write.mock.calls[0][0])).toContain('stray async error')

      thread.emit('exit', 1)
      await expect(promise).rejects.toBeInstanceOf(WorkerExitError)
      pool.shutdownNow()
    })

    it('does not write a thread error to the ended stderr after shutdownNow()', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        enableWorkerThreads: true,
      })
      const promise = pool.dispatch('doWork', []).catch(() => {})
      const thread = latestProcess()
      pool.shutdownNow()
      const write = jest.spyOn(pool.getStderr(), 'write')

      thread.emit('error', new Error('queued thread failure'))
      await promise
      expect(write).not.toHaveBeenCalled()
    })

    it('inherits the parent flags when nothing is requested', () =>
      withExecArgv(['--max-old-space-size=3000'], () => {
        const pool = new WorkerPool({
          workerPath: '/fake/worker.js',
          maxWorkers: 1,
          enableWorkerThreads: true,
          forkOptions: { execArgv: ['--max-old-space-size=3000'] },
          inheritedExecArgv: ['--max-old-space-size=3000'],
        })
        pool.dispatch('doWork', []).catch(() => {})
        expect(threadMock().mock.calls[0][1]?.execArgv).toBeUndefined()
        pool.shutdownNow()
      }))

    it('retries once without rejected inherited flags and reuses the result', () =>
      withExecArgv(['--max-old-space-size=3000', '--inspect'], () => {
        mockThreadConstructorErrors.push(
          invalidExecArgv('--max-old-space-size=3000')
        )
        const pool = new WorkerPool({
          workerPath: '/fake/worker.js',
          maxWorkers: 2,
          maxBootingWorkers: 2,
          enableWorkerThreads: true,
          forkOptions: {
            execArgv: ['--max-old-space-size=3000', '--conditions=foo'],
          },
          inheritedExecArgv: ['--max-old-space-size=3000'],
        })
        pool.dispatch('doWork', []).catch(() => {})
        pool.dispatch('doWork', []).catch(() => {})
        const calls = threadMock().mock.calls.map((c) => c[1]?.execArgv)
        expect(calls).toEqual([
          ['--max-old-space-size=3000', '--conditions=foo'],
          ['--conditions=foo'],
          // The second thread reuses the accepted flags without a retry.
          ['--conditions=foo'],
        ])
        pool.shutdownNow()
      }))

    it('rejects a requested flag the thread does not accept', () =>
      withExecArgv(['--stack-size=1200'], async () => {
        mockThreadConstructorErrors.push(invalidExecArgv('--stack-size=1200'))
        const pool = new WorkerPool({
          workerPath: '/fake/worker.js',
          maxWorkers: 1,
          enableWorkerThreads: true,
          // Requested by the caller, even though the parent has it too.
          forkOptions: { execArgv: ['--stack-size=1200', '--conditions=foo'] },
          inheritedExecArgv: [],
        })
        await expect(pool.dispatch('doWork', [])).rejects.toThrow(
          'invalid execArgv flags: --stack-size=1200'
        )
        expect(threadMock()).toHaveBeenCalledTimes(1)
        expect(spawnedProcesses).toHaveLength(0)
        pool.shutdownNow()
      }))

    it('rejects unparseable errors and a rejected retry without inheriting', () =>
      withExecArgv(
        ['--max-old-space-size=3000', '--inspect-wait'],
        async () => {
          const options = {
            workerPath: '/fake/worker.js',
            maxWorkers: 1,
            enableWorkerThreads: true,
            forkOptions: { execArgv: ['--max-old-space-size=3000'] },
            inheritedExecArgv: ['--max-old-space-size=3000'],
          }

          mockThreadConstructorErrors.push(
            Object.assign(new Error('something else'), {
              code: 'ERR_WORKER_INVALID_EXEC_ARGV',
            })
          )
          let pool = new WorkerPool(options)
          await expect(pool.dispatch('doWork', [])).rejects.toThrow(
            'something else'
          )
          pool.shutdownNow()

          mockThreadConstructorErrors.push(
            invalidExecArgv('--max-old-space-size=3000'),
            invalidExecArgv('--conditions=foo')
          )
          pool = new WorkerPool({
            ...options,
            forkOptions: {
              execArgv: ['--max-old-space-size=3000', '--conditions=foo'],
            },
          })
          await expect(pool.dispatch('doWork', [])).rejects.toThrow(
            'invalid execArgv flags: --conditions=foo'
          )
          const calls = threadMock().mock.calls.map((c) => c[1]?.execArgv)
          expect(calls).not.toContainEqual(undefined)
          expect(spawnedProcesses).toHaveLength(0)
          pool.shutdownNow()
        }
      ))
    it('messages threads with postMessage', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        enableWorkerThreads: true,
      })
      const promise = pool.dispatch('doWork', ['x'])
      const thread = latestProcess()
      // The double has no IPC send(); everything goes through postMessage
      expect(thread.send).toBeUndefined()
      expect(thread.sent[0][0]).toBe(CHILD_MESSAGE_INITIALIZE)

      replyReady(thread)
      const call = thread.sent.find((m) => m[0] === CHILD_MESSAGE_CALL)!
      expect(call[3]).toEqual(['x'])
      replyOk(thread, call[1] as number, 'done')
      await expect(promise).resolves.toBe('done')
      pool.shutdownNow()
    })

    it('reports a thread exit with its code and a null signal', async () => {
      const onWorkerExit = jest.fn()
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        enableWorkerThreads: true,
        onWorkerExit,
      })
      const promise = pool.dispatch('test', [])
      const thread = latestProcess()
      replyReady(thread)

      // worker_threads 'exit' only carries a code
      thread.emit('exit', 7)

      expect(onWorkerExit).toHaveBeenCalledWith(7, null)
      await expect(promise).rejects.toThrow(
        'Worker exited with code: 7 and signal: null'
      )
      pool.shutdownNow()
    })

    it('stops threads with terminate() on shutdownNow()', () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        enableWorkerThreads: true,
      })
      pool.dispatch('test', []).catch(() => {})
      const thread = latestProcess()

      pool.shutdownNow()

      expect(thread.terminate).toHaveBeenCalledTimes(1)
    })
  })

  // -----------------------------------------------------------------------
  // Arg sanitization for worker_threads
  // -----------------------------------------------------------------------
  describe('arg sanitization', () => {
    it('strips non-serializable values when enableWorkerThreads is true', () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        enableWorkerThreads: true,
      })
      pool.dispatch('doWork', [{ key: 'value', fn: () => {} }])
      const proc = latestProcess()
      replyReady(proc)
      const callMsg = proc.sent.find((m) => m[0] === CHILD_MESSAGE_CALL)!
      // Function should be stripped by JSON round-trip
      expect(callMsg[3]).toEqual([{ key: 'value' }])
      pool.shutdownNow()
    })

    it('preserves args as-is when enableWorkerThreads is false', () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        enableWorkerThreads: false,
      })
      const fn = () => {}
      pool.dispatch('doWork', [{ key: 'value', fn }])
      const proc = latestProcess()
      replyReady(proc)
      const callMsg = proc.sent.find((m) => m[0] === CHILD_MESSAGE_CALL)!
      // Function should still be present
      expect((callMsg[3] as any[])[0].fn).toBe(fn)
      pool.shutdownNow()
    })

    it('preserves args as-is for worker_threads when sanitizeArgs is false', () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        enableWorkerThreads: true,
        sanitizeArgs: false,
      })
      const buffer = new SharedArrayBuffer(4)
      const bytes = new Uint8Array([1, 2, 3])
      pool.dispatch('doWork', [{ bytes }, buffer])
      const proc = latestProcess()
      replyReady(proc)
      const callMsg = proc.sent.find((m) => m[0] === CHILD_MESSAGE_CALL)!
      // Values that only survive structured clone must not be JSON round-tripped
      expect((callMsg[3] as any[])[0].bytes).toBe(bytes)
      expect((callMsg[3] as any[])[1]).toBe(buffer)
      pool.shutdownNow()
    })
  })

  // -----------------------------------------------------------------------
  // Serialization / send failures
  // -----------------------------------------------------------------------
  describe('serialization failures', () => {
    function getCallMessages(proc: FakeChildProcess): unknown[][] {
      return proc.sent.filter((m) => m[0] === CHILD_MESSAGE_CALL)
    }

    /** Make the fake worker throw when the pool sends a CALL message */
    function throwOnCall(proc: FakeChildProcess, error: Error): void {
      const isCall = (message: unknown) =>
        (message as unknown[])[0] === CHILD_MESSAGE_CALL
      // Threads are messaged with postMessage, processes with send
      if (proc.postMessage) {
        const original = proc.postMessage.bind(proc)
        proc.postMessage = (message) => {
          if (isCall(message)) throw error
          return original(message)
        }
      } else {
        const original = proc.send.bind(proc)
        proc.send = (message, cb) => {
          if (isCall(message)) throw error
          return original(message, cb)
        }
      }
    }

    it('rejects a call with circular args and keeps the worker usable', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        enableWorkerThreads: true,
      })
      const warmup = pool.dispatch('warmup', [])
      const proc = latestProcess()
      replyReady(proc)
      replyOk(proc, getCallMessages(proc)[0][1] as number, 'ok')
      await warmup

      const circular: any = {}
      circular.self = circular
      await expect(pool.dispatch('doWork', [circular])).rejects.toThrow(
        TypeError
      )

      // The failed call must not occupy the worker's only concurrency slot
      const next = pool.dispatch('doWork', ['fine'])
      const calls = getCallMessages(proc)
      expect(calls).toHaveLength(2)
      expect(calls[1][2]).toBe('doWork')
      expect(calls[1][3]).toEqual(['fine'])
      replyOk(proc, calls[1][1] as number, 'done')
      await expect(next).resolves.toBe('done')
      expect(spawnedProcesses).toHaveLength(1)
      pool.shutdownNow()
    })

    it('rejects a call with BigInt args when sanitizing', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        enableWorkerThreads: true,
      })
      const promise = pool.dispatch('doWork', [BigInt(1)])
      replyReady(latestProcess())
      await expect(promise).rejects.toThrow(TypeError)
      pool.shutdownNow()
    })

    it('rejects a call whose send throws a DataCloneError when sanitizeArgs is false', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        enableWorkerThreads: true,
        sanitizeArgs: false,
      })
      const promise = pool.dispatch('doWork', [() => {}])
      const proc = latestProcess()
      const cloneError = new Error('could not be cloned')
      cloneError.name = 'DataCloneError'
      throwOnCall(proc, cloneError)
      replyReady(proc)
      await expect(promise).rejects.toBe(cloneError)
      pool.shutdownNow()
    })

    it('drains the next queued task on READY after a failing one', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        enableWorkerThreads: true,
      })
      const circular: any = {}
      circular.self = circular
      const bad = pool.dispatch('doWork', [circular])
      const good = pool.dispatch('doWork', ['fine'])
      const proc = latestProcess()

      // READY drains the queue; the failing task must not throw out of the
      // message handler or block the task queued behind it.
      expect(() => replyReady(proc)).not.toThrow()
      await expect(bad).rejects.toThrow(TypeError)

      const calls = getCallMessages(proc)
      expect(calls).toHaveLength(1)
      expect(calls[0][3]).toEqual(['fine'])
      replyOk(proc, calls[0][1] as number, 'done')
      await expect(good).resolves.toBe('done')
      pool.shutdownNow()
    })

    it.each(['ok', 'client error'] as const)(
      'drains past a failing queued task when an in-flight call completes (%s)',
      async (completion) => {
        const pool = new WorkerPool({
          workerPath: '/fake/worker.js',
          maxWorkers: 1,
          enableWorkerThreads: true,
        })
        const first = pool.dispatch('doWork', ['first'])
        const proc = latestProcess()
        replyReady(proc)
        const firstCall = getCallMessages(proc)[0]

        // Queued behind the in-flight call: a bad task, then a good one
        const circular: any = {}
        circular.self = circular
        const bad = pool.dispatch('doWork', [circular])
        const good = pool.dispatch('doWork', ['fine'])

        if (completion === 'ok') {
          replyOk(proc, firstCall[1] as number, 'first done')
          await expect(first).resolves.toBe('first done')
        } else {
          replyClientError(proc, firstCall[1] as number, 'Error', 'boom')
          await expect(first).rejects.toThrow('boom')
        }
        await expect(bad).rejects.toThrow(TypeError)

        // The good task must be sent even though the bad one never took the
        // freed slot
        const calls = getCallMessages(proc)
        expect(calls).toHaveLength(2)
        expect(calls[1][3]).toEqual(['fine'])
        replyOk(proc, calls[1][1] as number, 'done')
        await expect(good).resolves.toBe('done')
        pool.shutdownNow()
      }
    )
  })

  // -----------------------------------------------------------------------
  // Resolves non-absolute workerPath
  // -----------------------------------------------------------------------
  describe('workerPath', () => {
    it('resolves relative workerPath via require.resolve', () => {
      // This will attempt to resolve the path — test that it doesn't throw
      // for an absolute path
      const pool = new WorkerPool({
        workerPath: '/absolute/path/worker.js',
        maxWorkers: 1,
      })
      pool.shutdownNow()
    })
  })

  // -----------------------------------------------------------------------
  // shutdown() rejecting in-flight requests
  // -----------------------------------------------------------------------
  describe('shutdown() with in-flight requests', () => {
    it('rejects queued requests when pool ends while worker is booting', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        concurrencyPerWorker: 2,
      })
      const p1 = pool.dispatch('a', [])
      const p2 = pool.dispatch('b', [])
      const proc = latestProcess()

      // Tasks are queued (worker is booting), shutdown() rejects them
      const endPromise = pool.shutdown()
      proc.emit('exit', 0, null)
      await endPromise

      await expect(p1).rejects.toThrow(
        'Worker pool ended before task could be processed'
      )
      await expect(p2).rejects.toThrow(
        'Worker pool ended before task could be processed'
      )
    })

    it('resolves completed requests and rejects lingering ones on shutdown()', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        concurrencyPerWorker: 2,
      })
      const p1 = pool.dispatch('a', [])
      const p2 = pool.dispatch('b', [])
      const proc = latestProcess()

      // Worker becomes ready, both tasks dispatched
      replyReady(proc)
      const calls = proc.sent.filter((m) => m[0] === CHILD_MESSAGE_CALL)

      // Reply to p1 before shutdown()
      replyOk(proc, calls[0][1] as number, 'result-a')
      await expect(p1).resolves.toBe('result-a')

      const endPromise = pool.shutdown()
      proc.emit('exit', 0, null)
      await endPromise

      // p2 was still in-flight when the worker exited during shutdown
      await expect(p2).rejects.toThrow('Worker exited during shutdown')
    })
  })

  // -----------------------------------------------------------------------
  // Spawn error handling
  // -----------------------------------------------------------------------
  describe('spawn errors', () => {
    it('rejects in-flight requests when worker emits an error event', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
      })
      const promise = pool.dispatch('test', [])
      const proc = latestProcess()

      // Simulate a spawn error (e.g. ENOMEM)
      proc.emit('error', new Error('spawn ENOMEM'))

      await expect(promise).rejects.toThrow('spawn ENOMEM')
      pool.shutdownNow()
    })

    it('treats an exit after an error event as expected', async () => {
      const onWorkerExit = jest.fn()
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 3,
        maxBootingWorkers: 1,
        onWorkerExit,
      })
      const p1 = pool.dispatch('a', [])
      const proc = latestProcess()

      proc.emit('error', new Error('spawn ENOMEM'))
      proc.emit('exit', 1, null)
      await expect(p1).rejects.toThrow('spawn ENOMEM')

      expect(proc.killed).toBe(true)
      expect(onWorkerExit).not.toHaveBeenCalled()
      expect(pool.getWorkerCount()).toBe(0)

      // The booting slot was freed exactly once: with maxBootingWorkers 1,
      // two new dispatches spawn only one worker.
      const p2 = pool.dispatch('b', [])
      const p3 = pool.dispatch('c', [])
      expect(spawnedProcesses).toHaveLength(2)
      pool.shutdownNow()
      await expect(p2).rejects.toThrow('Worker pool closed')
      await expect(p3).rejects.toThrow('Worker pool closed')
    })

    it('keeps queued tasks while another worker can still run them', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 2,
        maxBootingWorkers: 2,
      })
      const p1 = pool.dispatch('a', [])
      const p2 = pool.dispatch('b', [])
      const [failing, healthy] = spawnedProcesses

      failing.emit('error', new Error('spawn ENOMEM'))
      expect(pool.getWorkerCount()).toBe(1)

      replyReady(healthy)
      const call = healthy.sent.find((m) => m[0] === CHILD_MESSAGE_CALL)!
      expect(call[2]).toBe('a')
      replyOk(healthy, call[1] as number, 'ok-a')
      await expect(p1).resolves.toBe('ok-a')
      const next = healthy.sent.filter((m) => m[0] === CHILD_MESSAGE_CALL)[1]
      expect(next[2]).toBe('b')
      replyOk(healthy, next[1] as number, 'ok-b')
      await expect(p2).resolves.toBe('ok-b')
      pool.shutdownNow()
    })
  })

  // -----------------------------------------------------------------------
  // Worker crash with queued tasks
  // -----------------------------------------------------------------------
  describe('worker crash with queued tasks', () => {
    it('removes crashed worker from pool and spawns replacement for queued tasks', () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
      })
      pool.dispatch('test', [])
      const proc = latestProcess()

      proc.emit('exit', 1, null)

      // Crashed worker removed and replacement spawned for queued task
      expect(spawnedProcesses).toHaveLength(2)
      expect(pool.getWorkerCount()).toBe(1)
      pool.shutdownNow()
    })

    it('spawns replacement worker for queued tasks after crash', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        concurrencyPerWorker: 1,
      })
      const p1 = pool.dispatch('first', []) // queued (worker booting)
      const p2 = pool.dispatch('second', []) // also queued

      const proc = latestProcess()
      // Worker crashes — queued tasks need a new worker
      proc.emit('exit', 1, null)

      // A new worker should be spawned for the queued tasks
      expect(spawnedProcesses).toHaveLength(2)

      // New worker becomes ready — first queued task dispatched
      const newProc = latestProcess()
      replyReady(newProc)
      let calls = newProc.sent.filter((m) => m[0] === CHILD_MESSAGE_CALL)
      expect(calls).toHaveLength(1)
      expect(calls[0][2]).toBe('first')

      // Complete first task — second dequeued
      replyOk(newProc, calls[0][1] as number, 'ok1')
      await expect(p1).resolves.toBe('ok1')

      calls = newProc.sent.filter((m) => m[0] === CHILD_MESSAGE_CALL)
      expect(calls).toHaveLength(2)
      expect(calls[1][2]).toBe('second')

      replyOk(newProc, calls[1][1] as number, 'ok2')
      await expect(p2).resolves.toBe('ok2')
      pool.shutdownNow()
    })
  })

  // -----------------------------------------------------------------------
  // Graceful shutdown rejects lingering in-flight requests
  // -----------------------------------------------------------------------
  describe('graceful shutdown with in-flight requests', () => {
    it('rejects queued requests when pool ends while booting', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
      })
      const promise = pool.dispatch('test', [])
      const proc = latestProcess()

      // Start graceful end — task is still queued (worker is booting)
      const endPromise = pool.shutdown()

      // Worker exits
      proc.emit('exit', 0, null)
      await endPromise

      await expect(promise).rejects.toThrow(
        'Worker pool ended before task could be processed'
      )
    })

    it('rejects active requests when worker exits during shutdown', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
      })
      const promise = pool.dispatch('test', [])
      const proc = latestProcess()

      // Worker becomes ready, task dispatched
      replyReady(proc)

      // Start graceful end — sends END message
      const endPromise = pool.shutdown()

      // Worker exits without completing the request
      proc.emit('exit', 0, null)
      await endPromise

      await expect(promise).rejects.toThrow('Worker exited during shutdown')
    })
  })

  // -----------------------------------------------------------------------
  // maxBootingWorkers
  // -----------------------------------------------------------------------
  describe('maxBootingWorkers', () => {
    it('defaults to ceil(maxWorkers/4) and throttles spawning', () => {
      // maxWorkers=3, default maxBootingWorkers = ceil(3/4) = 1
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 3,
        concurrencyPerWorker: 1,
      })

      // Dispatch 3 tasks — only 1 worker should spawn (booting limit = 1)
      pool.dispatch('a', [])
      pool.dispatch('b', [])
      pool.dispatch('c', [])
      expect(spawnedProcesses).toHaveLength(1)
      expect(pool.getWorkerCount()).toBe(1)

      // Worker 1 finishes booting → second worker spawns
      replyReady(spawnedProcesses[0])
      expect(spawnedProcesses).toHaveLength(2)
      expect(pool.getWorkerCount()).toBe(2)

      // Worker 2 finishes booting → third worker spawns
      replyReady(spawnedProcesses[1])
      expect(spawnedProcesses).toHaveLength(3)
      expect(pool.getWorkerCount()).toBe(3)

      pool.shutdownNow()
    })

    it('allows maxBootingWorkers=2 to spawn 2 concurrently', () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 4,
        maxBootingWorkers: 2,
        concurrencyPerWorker: 1,
      })

      // Dispatch 4 tasks — 2 workers should spawn (booting limit = 2)
      pool.dispatch('a', [])
      pool.dispatch('b', [])
      pool.dispatch('c', [])
      pool.dispatch('d', [])
      expect(spawnedProcesses).toHaveLength(2)

      // First worker becomes ready → third worker spawns
      replyReady(spawnedProcesses[0])
      expect(spawnedProcesses).toHaveLength(3)

      // Second worker becomes ready → fourth worker spawns
      replyReady(spawnedProcesses[1])
      expect(spawnedProcesses).toHaveLength(4)

      pool.shutdownNow()
    })

    it('spawns all immediately when maxBootingWorkers equals maxWorkers', () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 3,
        maxBootingWorkers: 3,
        concurrencyPerWorker: 1,
      })

      pool.dispatch('a', [])
      pool.dispatch('b', [])
      pool.dispatch('c', [])
      expect(spawnedProcesses).toHaveLength(3)

      pool.shutdownNow()
    })

    it('queues tasks when booting limit is reached and dispatches on READY', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 2,
        maxBootingWorkers: 1,
        concurrencyPerWorker: 1,
      })

      const p1 = pool.dispatch('first', [])
      const p2 = pool.dispatch('second', [])
      expect(spawnedProcesses).toHaveLength(1)

      const proc1 = spawnedProcesses[0]
      // No CALL messages yet — worker is still booting
      expect(
        proc1.sent.filter((m) => m[0] === CHILD_MESSAGE_CALL)
      ).toHaveLength(0)

      // Worker 1 finishes booting → first task dispatched, second worker spawns
      replyReady(proc1)
      let calls1 = proc1.sent.filter((m) => m[0] === CHILD_MESSAGE_CALL)
      expect(calls1).toHaveLength(1)
      expect(calls1[0][2]).toBe('first')
      // Second worker spawned for the remaining queued task
      expect(spawnedProcesses).toHaveLength(2)

      // Complete first task — 'second' dequeued to worker 1 (still in queue)
      replyOk(proc1, calls1[0][1] as number, 'result1')
      await expect(p1).resolves.toBe('result1')

      // 'second' was dequeued to worker 1 after 'first' completed
      calls1 = proc1.sent.filter((m) => m[0] === CHILD_MESSAGE_CALL)
      expect(calls1).toHaveLength(2)
      expect(calls1[1][2]).toBe('second')

      // Complete second task
      replyOk(proc1, calls1[1][1] as number, 'result2')
      await expect(p2).resolves.toBe('result2')

      pool.shutdownNow()
    })

    it('queues tasks while worker is booting, dispatches on READY', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        maxBootingWorkers: 1,
        concurrencyPerWorker: 2,
      })

      // Dispatch two tasks — both should be queued (worker is booting)
      const p1 = pool.dispatch('a', [])
      const p2 = pool.dispatch('b', [])
      expect(spawnedProcesses).toHaveLength(1)

      const proc = spawnedProcesses[0]
      // No CALL messages yet — worker is still booting
      let callMessages = proc.sent.filter((m) => m[0] === CHILD_MESSAGE_CALL)
      expect(callMessages).toHaveLength(0)

      // Worker finishes booting — queued tasks are dispatched
      replyReady(proc)
      callMessages = proc.sent.filter((m) => m[0] === CHILD_MESSAGE_CALL)
      expect(callMessages).toHaveLength(2)

      // Resolve both
      replyOk(proc, callMessages[0][1] as number, 'ra')
      replyOk(proc, callMessages[1][1] as number, 'rb')
      await expect(p1).resolves.toBe('ra')
      await expect(p2).resolves.toBe('rb')

      pool.shutdownNow()
    })

    it('frees booting slot when a booting worker crashes, allowing new spawn', () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 3,
        maxBootingWorkers: 1,
        concurrencyPerWorker: 1,
      })

      pool.dispatch('a', [])
      pool.dispatch('b', [])
      pool.dispatch('c', [])
      expect(spawnedProcesses).toHaveLength(1)

      // Crash the booting worker — frees the booting slot
      // Queued tasks cause a new worker to spawn
      spawnedProcesses[0].emit('exit', 1, null)

      expect(spawnedProcesses.length).toBeGreaterThanOrEqual(2)

      pool.shutdownNow()
    })

    it('shuts down cleanly with booting workers on shutdown()', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 2,
        maxBootingWorkers: 1,
        concurrencyPerWorker: 1,
      })

      pool.dispatch('a', [])
      expect(spawnedProcesses).toHaveLength(1)

      // End the pool while the worker is still booting
      const endPromise = pool.shutdown()
      spawnedProcesses[0].emit('exit', 0, null)
      const result = await endPromise
      expect(result).toEqual({ forceExited: false })
    })

    it('spawns workers for queued tasks after READY frees a booting slot', () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 4,
        maxBootingWorkers: 1,
        concurrencyPerWorker: 1,
      })

      // Dispatch 4 tasks — only 1 worker spawns
      pool.dispatch('a', [])
      pool.dispatch('b', [])
      pool.dispatch('c', [])
      pool.dispatch('d', [])
      expect(spawnedProcesses).toHaveLength(1)

      // Worker 1 becomes ready → tasks are queued, new worker spawns
      replyReady(spawnedProcesses[0])
      expect(spawnedProcesses).toHaveLength(2)

      // Worker 2 becomes ready → another worker spawns
      replyReady(spawnedProcesses[1])
      expect(spawnedProcesses).toHaveLength(3)

      // Worker 3 becomes ready → last worker spawns
      replyReady(spawnedProcesses[2])
      expect(spawnedProcesses).toHaveLength(4)

      pool.shutdownNow()
    })

    it('throws when maxBootingWorkers is 0', () => {
      expect(
        () =>
          new WorkerPool({
            workerPath: '/fake/worker.js',
            maxWorkers: 2,
            maxBootingWorkers: 0,
          })
      ).toThrow('maxBootingWorkers must be at least 1')
    })

    it('frees booting slot when setup error occurs and queued tasks proceed', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 2,
        maxBootingWorkers: 1,
        concurrencyPerWorker: 1,
      })

      // Dispatch 2 tasks — only 1 worker spawns (booting limit = 1)
      const p1 = pool.dispatch('a', [])
      const p2 = pool.dispatch('b', [])
      expect(spawnedProcesses).toHaveLength(1)

      // Worker 1 fails setup — booting slot freed, queued tasks dispatched
      // Task 'a' goes to worker 1 (now available), worker 2 spawns for remaining
      replySetupError(spawnedProcesses[0], 'Error', 'setup failed')

      // Worker 1 should have task 'a' dispatched to it
      const proc1 = spawnedProcesses[0]
      let proc1Calls = proc1.sent.filter((m) => m[0] === CHILD_MESSAGE_CALL)
      expect(proc1Calls).toHaveLength(1)
      expect(proc1Calls[0][2]).toBe('a')

      // A second worker should spawn since the booting slot was freed
      expect(spawnedProcesses).toHaveLength(2)

      // Complete task 'a' on worker 1 — 'b' dequeued to worker 1
      replyOk(proc1, proc1Calls[0][1] as number, 'result-a')
      await expect(p1).resolves.toBe('result-a')

      // Task 'b' was dequeued to worker 1 after 'a' completed
      proc1Calls = proc1.sent.filter((m) => m[0] === CHILD_MESSAGE_CALL)
      expect(proc1Calls).toHaveLength(2)
      expect(proc1Calls[1][2]).toBe('b')

      replyOk(proc1, proc1Calls[1][1] as number, 'result-b')
      await expect(p2).resolves.toBe('result-b')

      pool.shutdownNow()
    })
  })

  // -----------------------------------------------------------------------
  // Per-worker timeout
  // -----------------------------------------------------------------------
  describe('per-worker timeout', () => {
    beforeEach(() => {
      jest.useFakeTimers()
    })

    afterEach(() => {
      jest.useRealTimers()
    })

    it('kills a single hung worker and rejects its requests', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 2,
        maxBootingWorkers: 2,
        concurrencyPerWorker: 1,
        timeout: 1000,
      })

      const p1 = pool.dispatch('slow', [])
      const p2 = pool.dispatch('fast', [])
      expect(spawnedProcesses).toHaveLength(2)

      const proc1 = spawnedProcesses[0]
      const proc2 = spawnedProcesses[1]
      replyReady(proc1)
      replyReady(proc2)

      // Complete p2 immediately
      const calls2 = proc2.sent.filter((m) => m[0] === CHILD_MESSAGE_CALL)
      replyOk(proc2, calls2[0][1] as number, 'fast-result')
      await expect(p2).resolves.toBe('fast-result')

      // p1 is still in-flight — advance past timeout
      jest.advanceTimersByTime(1500)

      // p1 should be rejected due to timeout
      await expect(p1).rejects.toThrow('Worker timed out')

      // proc1 should be killed
      expect(proc1.killed).toBe(true)
      // proc2 should still be alive (not killed)
      expect(proc2.killed).toBe(false)

      pool.shutdownNow()
    })

    it('does not kill workers without in-flight requests', () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        timeout: 1000,
      })

      pool.dispatch('test', [])
      const proc = latestProcess()
      replyReady(proc)

      // Complete the request
      const calls = proc.sent.filter((m) => m[0] === CHILD_MESSAGE_CALL)
      replyOk(proc, calls[0][1] as number, 'done')

      // Advance past timeout — worker is idle, should not be killed
      jest.advanceTimersByTime(2000)
      expect(proc.killed).toBe(false)
      expect(pool.getWorkerCount()).toBe(1)

      pool.shutdownNow()
    })

    it('calls onActivity on message events', () => {
      const onActivity = jest.fn()
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        onActivity,
      })

      pool.dispatch('test', [])
      const proc = latestProcess()

      // READY triggers activity
      replyReady(proc)
      expect(onActivity).toHaveBeenCalled()

      const callsBefore = onActivity.mock.calls.length
      // OK triggers activity
      const calls = proc.sent.filter((m) => m[0] === CHILD_MESSAGE_CALL)
      replyOk(proc, calls[0][1] as number, 'result')
      expect(onActivity).toHaveBeenCalledTimes(callsBefore + 1)

      pool.shutdownNow()
    })

    it('resets timeout when worker reports activity', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        concurrencyPerWorker: 2,
        timeout: 1000,
      })

      const p1 = pool.dispatch('long', [])
      const p2 = pool.dispatch('short', [])
      const proc = latestProcess()
      replyReady(proc)

      const calls = proc.sent.filter((m) => m[0] === CHILD_MESSAGE_CALL)

      // Advance 800ms — then complete p2, which resets activity timestamp
      jest.advanceTimersByTime(800)
      replyOk(proc, calls[1][1] as number, 'short-result')
      await expect(p2).resolves.toBe('short-result')

      // Advance another 800ms — total 1600ms from start, but only 800ms
      // since last activity, so p1 should NOT be timed out
      jest.advanceTimersByTime(800)
      expect(proc.killed).toBe(false)

      // Advance another 500ms — now 1300ms since last activity, past timeout
      jest.advanceTimersByTime(500)
      await expect(p1).rejects.toThrow('Worker timed out')

      pool.shutdownNow()
    })

    it('spawns replacement workers for queued tasks after timeout', () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        concurrencyPerWorker: 1,
        timeout: 1000,
      })

      const p1 = pool.dispatch('hung', [])
      const p2 = pool.dispatch('queued', []) // waiting in queue
      // Suppress unhandled rejections from shutdownNow()
      p1.catch(() => {})
      p2.catch(() => {})
      const proc1 = latestProcess()
      replyReady(proc1)

      expect(spawnedProcesses).toHaveLength(1)

      // Timeout kills the hung worker
      jest.advanceTimersByTime(1500)
      expect(proc1.killed).toBe(true)

      // A replacement worker should be spawned for the queued task
      expect(spawnedProcesses).toHaveLength(2)
      expect(pool.getWorkerCount()).toBe(1)

      pool.shutdownNow()
    })

    it('clears timeout interval on shutdown()', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        timeout: 1000,
      })

      const endPromise = pool.shutdown()
      await endPromise

      // Advancing timers should not cause issues
      jest.advanceTimersByTime(5000)
    })
  })

  // -----------------------------------------------------------------------
  // Spawn error rejects queued tasks
  // -----------------------------------------------------------------------
  describe('spawn error rejects queued tasks', () => {
    it('rejects both in-flight and queued tasks on spawn error', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        concurrencyPerWorker: 1,
      })
      const p1 = pool.dispatch('first', [])
      const p2 = pool.dispatch('second', []) // queued — only 1 worker, at capacity

      const proc = latestProcess()

      // Simulate a spawn error (e.g. ENOMEM)
      proc.emit('error', new Error('spawn ENOMEM'))

      await expect(p1).rejects.toThrow('spawn ENOMEM')
      await expect(p2).rejects.toThrow('spawn ENOMEM')
      pool.shutdownNow()
    })
  })

  // -----------------------------------------------------------------------
  // Booting worker timeout
  // -----------------------------------------------------------------------
  describe('booting worker timeout', () => {
    beforeEach(() => {
      jest.useFakeTimers()
    })

    afterEach(() => {
      jest.useRealTimers()
    })

    it('kills a booting worker that never sends READY within timeout', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        timeout: 1000,
      })

      const promise = pool.dispatch('test', [])
      const proc1 = latestProcess()

      // Do NOT call replyReady — worker stays in BOOTING state
      // Advance past timeout
      jest.advanceTimersByTime(1500)

      // The booting worker should be killed
      expect(proc1.killed).toBe(true)

      // A replacement worker should be spawned for the queued task
      expect(spawnedProcesses).toHaveLength(2)
      const proc2 = latestProcess()

      // The replacement worker completes the task
      replyReady(proc2)
      const calls = proc2.sent.filter((m) => m[0] === CHILD_MESSAGE_CALL)
      expect(calls).toHaveLength(1)
      replyOk(proc2, calls[0][1] as number, 'done')
      await expect(promise).resolves.toBe('done')

      pool.shutdownNow()
    })

    it('spawns replacement for queued tasks after booting worker times out', () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 2,
        maxBootingWorkers: 1,
        timeout: 1000,
      })

      pool.dispatch('a', [])
      pool.dispatch('b', [])
      expect(spawnedProcesses).toHaveLength(1)

      const proc1 = spawnedProcesses[0]

      // Worker 1 stays booting — timeout fires
      jest.advanceTimersByTime(1500)

      expect(proc1.killed).toBe(true)
      // A replacement should be spawned for the remaining queued task
      expect(spawnedProcesses.length).toBeGreaterThanOrEqual(2)

      pool.shutdownNow()
    })

    it('does not kill a booting worker before timeout elapses', () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        timeout: 2000,
      })

      pool.dispatch('test', [])
      const proc = latestProcess()

      // Advance less than timeout
      jest.advanceTimersByTime(1000)

      expect(proc.killed).toBe(false)

      // Now make it ready — should work fine
      replyReady(proc)
      expect(proc.killed).toBe(false)

      pool.shutdownNow()
    })

    it('stops replacing workers that keep timing out while booting', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        timeout: 1000,
      })

      const promise = pool.dispatch('test', [])
      for (let i = 0; i < 5; i++) {
        jest.advanceTimersByTime(1500)
      }

      // Three attempts, then the queued call is rejected so the caller's
      // retry policy can act.
      expect(spawnedProcesses).toHaveLength(3)
      expect(spawnedProcesses.every((p) => p.killed)).toBe(true)
      await expect(promise).rejects.toBeInstanceOf(WorkerExitError)
      expect(pool.getWorkerCount()).toBe(0)

      pool.shutdownNow()
    })
  })

  // -----------------------------------------------------------------------
  // onWorkerExit called on timeout
  // -----------------------------------------------------------------------
  describe('onWorkerExit on timeout', () => {
    beforeEach(() => {
      jest.useFakeTimers()
    })

    afterEach(() => {
      jest.useRealTimers()
    })

    it('calls onWorkerExit when a running worker times out', async () => {
      const onWorkerExit = jest.fn()
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        timeout: 1000,
        onWorkerExit,
      })

      const promise = pool.dispatch('slow', [])
      const proc = latestProcess()
      replyReady(proc)

      // Advance past timeout
      jest.advanceTimersByTime(1500)

      await expect(promise).rejects.toThrow('Worker timed out')
      expect(onWorkerExit).toHaveBeenCalledWith(null, 'SIGKILL')

      pool.shutdownNow()
    })

    it('calls onWorkerExit when a booting worker times out', () => {
      const onWorkerExit = jest.fn()
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        timeout: 1000,
        onWorkerExit,
      })

      pool.dispatch('test', [])

      // Worker stays booting — timeout fires
      jest.advanceTimersByTime(1500)

      expect(onWorkerExit).toHaveBeenCalledWith(null, 'SIGKILL')

      pool.shutdownNow()
    })

    it('marks exits caused by the pool killing a hung booting worker', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        timeout: 1000,
      })

      const promise = pool.dispatch('test', []).catch((err) => err)

      // Every replacement hangs while booting too, until the pool gives up.
      for (let i = 0; i < 3; i++) {
        jest.advanceTimersByTime(1500)
      }

      const err = (await promise) as WorkerExitError
      expect(err).toBeInstanceOf(WorkerExitError)
      expect(err.signal).toBe('SIGKILL')
      expect(err.killedByPool).toBe(true)

      pool.shutdownNow()
    })

    it('holds back queued calls after an external kill until the caller resumes', async () => {
      let resume: () => void = () => {}
      const onExternalKill = jest.fn(
        () => new Promise<void>((resolve) => (resume = resolve))
      )
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 2,
        maxBootingWorkers: 2,
        onExternalKill,
      })
      const calls = (proc: ReturnType<typeof latestProcess>) =>
        proc.sent.filter((m) => m[0] === CHILD_MESSAGE_CALL)

      const killedCall = pool.dispatch('a', [1]).catch((err) => err)
      const survivingCall = pool.dispatch('a', [2])
      const queuedCall = pool.dispatch('a', [3])
      expect(spawnedProcesses).toHaveLength(2)
      const [killed, survivor] = spawnedProcesses
      replyReady(killed)
      replyReady(survivor)
      expect(calls(killed)).toHaveLength(1)
      expect(calls(survivor)).toHaveLength(1)

      killed.emit('exit', null, 'SIGKILL')
      expect(onExternalKill).toHaveBeenCalledWith({
        code: null,
        signal: 'SIGKILL',
        methods: ['a'],
      })
      const err = (await killedCall) as WorkerExitError
      expect(err).toBeInstanceOf(WorkerExitError)
      expect(err.killedByPool).toBe(false)

      // The surviving worker frees up, but the queued call waits, and no
      // replacement is spawned for it.
      replyOk(survivor, calls(survivor)[0][1] as number, 'two')
      await expect(survivingCall).resolves.toBe('two')
      const newCall = pool.dispatch('a', [4])
      expect(calls(survivor)).toHaveLength(1)
      expect(spawnedProcesses).toHaveLength(2)

      resume()
      // The pool resumes from a promise callback.
      for (let i = 0; i < 5; i++) await Promise.resolve()
      expect(calls(survivor)).toHaveLength(2)
      expect(calls(survivor)[1][3]).toEqual([3])
      expect(spawnedProcesses).toHaveLength(3)

      replyOk(survivor, calls(survivor)[1][1] as number, 'three')
      await expect(queuedCall).resolves.toBe('three')
      pool.shutdownNow()
      await newCall.catch(() => {})
    })

    it('rejects only queued calls with rejectQueued', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
      })
      const running = pool.dispatch('a', [1])
      const queued = pool.dispatch('a', [2]).catch((err) => err)
      const proc = latestProcess()
      replyReady(proc)

      const error = new Error('gave up')
      pool.rejectQueued(error)
      await expect(queued).resolves.toBe(error)
      const [call] = proc.sent.filter((m) => m[0] === CHILD_MESSAGE_CALL)
      replyOk(proc, call[1] as number, 'one')
      await expect(running).resolves.toBe('one')
      pool.shutdownNow()
    })

    it('does not hold back calls after a timeout kill', () => {
      const onExternalKill = jest.fn(() => new Promise<void>(() => {}))
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
        timeout: 1000,
        onExternalKill,
      })
      pool.dispatch('slow', []).catch(() => {})
      replyReady(latestProcess())
      jest.advanceTimersByTime(1500)
      expect(onExternalKill).not.toHaveBeenCalled()
      pool.shutdownNow()
    })

    it('does not mark a SIGKILL from outside the pool as killed by the pool', async () => {
      const pool = new WorkerPool({
        workerPath: '/fake/worker.js',
        maxWorkers: 1,
      })

      const promise = pool.dispatch('test', []).catch((err) => err)
      const proc = latestProcess()
      replyReady(proc)
      proc.emit('exit', null, 'SIGKILL')

      const err = (await promise) as WorkerExitError
      expect(err).toBeInstanceOf(WorkerExitError)
      expect(err.signal).toBe('SIGKILL')
      expect(err.killedByPool).toBe(false)

      pool.shutdownNow()
    })
  })
})

// ---------------------------------------------------------------------------
// Child-side protocol handler (real require() of fixture modules)
// ---------------------------------------------------------------------------
describe('createMessageHandler', () => {
  let fixtureDir: string

  beforeAll(() => {
    fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'worker-child-common-'))
  })

  afterAll(() => {
    fs.rmSync(fixtureDir, { recursive: true, force: true })
  })

  function writeFixture(name: string, source: string): string {
    const file = path.join(fixtureDir, name)
    fs.writeFileSync(file, source)
    return file
  }

  function createHandler() {
    const sent: unknown[][] = []
    const handler = createMessageHandler({
      send: (message) => sent.push(message),
      disconnect: () => {},
    })
    return { sent, handler }
  }

  it('reports a module that throws at require time as a load error', () => {
    const workerPath = writeFixture(
      'throws-on-load.js',
      `throw new Error('boom at load')`
    )
    const { sent, handler } = createHandler()

    handler([CHILD_MESSAGE_INITIALIZE, workerPath, []] as ChildMessage)

    expect(sent).toHaveLength(1)
    const [type, name, message, stack] = sent[0]
    expect(type).toBe(PARENT_MESSAGE_LOAD_ERROR)
    expect(name).toBe('Error')
    expect(message).toBe('boom at load')
    expect(stack).toContain('boom at load')
  })

  it('answers a call with a client error when the module failed to load', () => {
    const workerPath = writeFixture(
      'throws-on-load-2.js',
      `throw new Error('boom at load')`
    )
    const { sent, handler } = createHandler()
    handler([CHILD_MESSAGE_INITIALIZE, workerPath, []] as ChildMessage)

    expect(() =>
      handler([CHILD_MESSAGE_CALL, 1, 'doWork', []] as ChildMessage)
    ).not.toThrow()

    const reply = sent[1]
    expect(reply[0]).toBe(PARENT_MESSAGE_CLIENT_ERROR)
    expect(reply[1]).toBe(1)
    expect(reply[3]).toBe('Worker module is not loaded')
  })

  it('still reports setup() failures as setup errors and keeps serving calls', () => {
    const workerPath = writeFixture(
      'setup-throws.js',
      `exports.setup = () => { throw new Error('boom in setup') }
       exports.doWork = (x) => x * 2`
    )
    const { sent, handler } = createHandler()

    handler([CHILD_MESSAGE_INITIALIZE, workerPath, []] as ChildMessage)
    expect(sent[0][0]).toBe(PARENT_MESSAGE_SETUP_ERROR)
    expect(sent[0][2]).toBe('boom in setup')

    handler([CHILD_MESSAGE_CALL, 1, 'doWork', [21]] as ChildMessage)
    expect(sent[1]).toEqual([PARENT_MESSAGE_OK, 1, 42])
  })

  it('sends READY after a module without setup() loads', () => {
    const workerPath = writeFixture('no-setup.js', `exports.doWork = () => 1`)
    const { sent, handler } = createHandler()

    handler([CHILD_MESSAGE_INITIALIZE, workerPath, []] as ChildMessage)
    expect(sent).toEqual([[PARENT_MESSAGE_READY]])
  })

  it('delivers the latest notification only after an async setup() settles', async () => {
    const workerPath = writeFixture(
      'notify-async-setup.js',
      `let ready = false
       exports.received = []
       exports.setup = () => new Promise((r) => { exports.finishSetup = () => { ready = true; r() } })
       exports.onNotify = (payload) => {
         if (!ready) throw new Error('not set up')
         exports.received.push(payload)
       }`
    )
    const { sent, handler } = createHandler()
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    try {
      handler([CHILD_MESSAGE_INITIALIZE, workerPath, []] as ChildMessage)
      handler([CHILD_MESSAGE_NOTIFY, 'first'] as ChildMessage)
      handler([CHILD_MESSAGE_NOTIFY, 'latest'] as ChildMessage)
      const worker = require(workerPath)
      expect(worker.received).toEqual([])
      worker.finishSetup()
      // Let the setup promise's callbacks run.
      for (let i = 0; i < 5; i++) await Promise.resolve()
      expect(sent).toEqual([[PARENT_MESSAGE_READY]])
      expect(worker.received).toEqual(['latest'])
      expect(errorSpy).not.toHaveBeenCalled()
    } finally {
      errorSpy.mockRestore()
    }
  })

  it('logs a rejected async onNotify() instead of leaving it unhandled', async () => {
    const workerPath = writeFixture(
      'notify-rejects.js',
      `exports.onNotify = async () => { throw new Error('notify boom') }`
    )
    const { handler } = createHandler()
    const errorSpy = jest.spyOn(console, 'error').mockImplementation(() => {})
    try {
      handler([CHILD_MESSAGE_INITIALIZE, workerPath, []] as ChildMessage)
      handler([CHILD_MESSAGE_NOTIFY, 'x'] as ChildMessage)
      for (let i = 0; i < 5; i++) await Promise.resolve()
      expect(errorSpy).toHaveBeenCalledWith(
        'Worker onNotify() threw:',
        expect.objectContaining({ message: 'notify boom' })
      )
    } finally {
      errorSpy.mockRestore()
    }
  })
})

// ---------------------------------------------------------------------------
// Child-process entry point
// ---------------------------------------------------------------------------
describe('worker-process-child', () => {
  const originalSend = process.send
  const originalDisconnect = process.disconnect

  afterEach(() => {
    process.send = originalSend
    process.disconnect = originalDisconnect
    jest.restoreAllMocks()
  })

  it('exits after END instead of waiting for lingering handles', () => {
    const calls: string[] = []
    process.send = jest.fn(() => true) as typeof process.send
    process.disconnect = jest.fn(() => {
      calls.push('disconnect')
    })
    // A leftover ref'd timer or socket (e.g. from user code) would otherwise
    // keep the child alive until the pool force-kills it.
    const exitSpy = jest.spyOn(process, 'exit').mockImplementation((() => {
      calls.push('exit')
    }) as typeof process.exit)
    // Exiting waits for stdout/stderr to flush queued writes first.
    const flushCallbacks: Record<'stdout' | 'stderr', (() => void)[]> = {
      stdout: [],
      stderr: [],
    }
    for (const name of ['stdout', 'stderr'] as const) {
      jest
        .spyOn(process[name], 'write')
        .mockImplementation((chunk: any, cb?: any) => {
          calls.push(`flush ${name}`)
          expect(chunk).toBe('')
          flushCallbacks[name].push(cb)
          return true
        })
    }

    const listenersBefore = process.listeners('message')
    jest.isolateModules(() => {
      require('./worker-process-child') as typeof import('./worker-process-child')
    })
    const listener = process
      .listeners('message')
      .find((l) => !listenersBefore.includes(l))!
    expect(listener).toBeDefined()

    listener([CHILD_MESSAGE_END], undefined)

    expect(calls).toEqual(['disconnect', 'flush stdout', 'flush stderr'])
    // Doesn't exit until both streams have flushed.
    flushCallbacks.stdout[0]()
    expect(exitSpy).not.toHaveBeenCalled()
    flushCallbacks.stderr[0]()
    expect(calls).toEqual([
      'disconnect',
      'flush stdout',
      'flush stderr',
      'exit',
    ])
    expect(exitSpy).toHaveBeenCalledWith(0)
    // The message listener is removed so no further messages are handled.
    expect(process.listeners('message')).not.toContain(listener)
  })
})
