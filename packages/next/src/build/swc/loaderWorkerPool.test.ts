import { EventEmitter } from 'events'

type NapiWorkerCreation = {
  workerId: number
  options: { filename: string; cwd: string }
}
type NapiWorkerTermination = {
  options: { filename: string; cwd: string }
  workerId: number
}

const mockWorkers: FakeWorker[] = []
let mockConstructorError: Error | undefined

class FakeWorker extends EventEmitter {
  terminate = jest.fn(() => Promise.resolve(1))

  constructor(
    public filename: string,
    public options: { workerData: Record<string, unknown> }
  ) {
    super()
  }
}

jest.mock('worker_threads', () => ({
  Worker: jest.fn().mockImplementation((filename, options) => {
    if (mockConstructorError) {
      const error = mockConstructorError
      mockConstructorError = undefined
      throw error
    }
    const worker = new FakeWorker(filename, options)
    mockWorkers.push(worker)
    return worker
  }),
}))

/**
 * Fake native bindings. Like the real ones, `workerCreationFailed` only handles
 * a report for a creation that is still pending, i.e. whose worker has not
 * reported itself as created yet.
 */
function setup() {
  let creator: ((creation: NapiWorkerCreation) => void) | undefined
  let terminator: ((termination: NapiWorkerTermination) => void) | undefined
  const pending = new Set<number>()
  const failures: Array<{
    workerId: number
    reason: string
    handled: boolean
  }> = []
  const exited: number[] = []

  const bindings = {
    registerWorkerScheduler(
      create: (creation: NapiWorkerCreation) => void,
      terminate: (termination: NapiWorkerTermination) => void
    ) {
      creator = create
      terminator = terminate
    },
    workerCreationFailed(workerId: number, reason: string) {
      const handled = pending.delete(workerId)
      failures.push({ workerId, reason, handled })
      return handled
    },
    workerExited(workerId: number) {
      exited.push(workerId)
    },
  }

  let runLoaderWorkerPool!: typeof import('./loaderWorkerPool').runLoaderWorkerPool
  // A fresh module per test, so that tracked workers don't leak between tests.
  jest.isolateModules(() => {
    runLoaderWorkerPool = (
      require('./loaderWorkerPool') as typeof import('./loaderWorkerPool')
    ).runLoaderWorkerPool
  })
  runLoaderWorkerPool(bindings, '/binding.node')

  const options = { filename: '/pool-a/worker.js', cwd: '/pool-a' }
  return {
    failures,
    exited,
    create(workerId: number, poolOptions = options) {
      pending.add(workerId)
      creator!({ workerId, options: poolOptions })
      return mockWorkers[mockWorkers.length - 1]
    },
    /** What the worker thread does once its script has loaded. */
    ready(workerId: number) {
      pending.delete(workerId)
    },
    terminate(workerId: number, poolOptions = options) {
      terminator!({ options: poolOptions, workerId })
    },
  }
}

describe('runLoaderWorkerPool', () => {
  beforeEach(() => {
    mockWorkers.length = 0
    mockConstructorError = undefined
  })

  it('passes the worker id to the worker and terminates it on request', () => {
    const pool = setup()
    const worker = pool.create(4)

    expect(worker.filename).toBe('/pool-a/worker.js')
    expect(worker.options.workerData).toEqual({
      bindingPath: '/binding.node',
      cwd: '/pool-a',
      workerId: 4,
    })

    pool.ready(4)
    pool.terminate(4)
    expect(worker.terminate).toHaveBeenCalledTimes(1)

    // The worker is no longer tracked, so a second request is a no-op.
    pool.terminate(4)
    expect(worker.terminate).toHaveBeenCalledTimes(1)

    // Its exit after termination is not a creation failure, nor reported as
    // an exit of a ready worker.
    worker.emit('exit', 1)
    expect(pool.failures).toEqual([
      { workerId: 4, reason: expect.any(String), handled: false },
    ])
    expect(pool.exited).toEqual([])
  })

  it.each([0, 1])(
    'reports an exit with code %i of a ready worker and stops tracking it',
    (code) => {
      const pool = setup()
      const worker = pool.create(9)
      pool.ready(9)

      worker.emit('exit', code)

      expect(pool.exited).toEqual([9])
      expect(pool.failures.filter((failure) => failure.handled)).toEqual([])
      // The worker is gone, so terminating it is a no-op.
      pool.terminate(9)
      expect(worker.terminate).not.toHaveBeenCalled()
    }
  )

  it('reports an error before the worker is ready and stops tracking it', () => {
    const pool = setup()
    const worker = pool.create(1)

    worker.emit('error', new Error('Cannot find module'))

    expect(pool.failures).toEqual([
      {
        workerId: 1,
        reason: expect.stringContaining('Cannot find module'),
        handled: true,
      },
    ])
    pool.terminate(1)
    expect(worker.terminate).not.toHaveBeenCalled()
  })

  it.each([0, 1])(
    'reports an exit with code %i before the worker is ready',
    (code) => {
      const pool = setup()
      const worker = pool.create(2)

      worker.emit('exit', code)

      expect(pool.failures).toEqual([
        {
          workerId: 2,
          reason: expect.stringContaining(`code ${code}`),
          handled: true,
        },
      ])
      expect(pool.exited).toEqual([])
      pool.terminate(2)
      expect(worker.terminate).not.toHaveBeenCalled()
    }
  )

  it('handles an error followed by an exit as a single failure', () => {
    const pool = setup()
    const worker = pool.create(3)

    worker.emit('error', new Error('boom'))
    worker.emit('exit', 1)

    expect(pool.failures.filter((failure) => failure.handled)).toEqual([
      { workerId: 3, reason: expect.stringContaining('boom'), handled: true },
    ])
  })

  it('reports a throwing worker constructor instead of throwing', () => {
    const pool = setup()
    mockConstructorError = new Error('ERR_WORKER_PATH')

    expect(() => pool.create(5)).not.toThrow()

    expect(mockWorkers).toEqual([])
    expect(pool.failures).toEqual([
      {
        workerId: 5,
        reason: expect.stringContaining('ERR_WORKER_PATH'),
        handled: true,
      },
    ])
  })

  it('rethrows an error of a worker that is already ready', () => {
    const pool = setup()
    const worker = pool.create(6)
    pool.ready(6)

    const error = new Error('uncaught in a ready worker')
    expect(() => worker.emit('error', error)).toThrow(error)

    // The ready worker is still tracked and can be terminated.
    pool.terminate(6)
    expect(worker.terminate).toHaveBeenCalledTimes(1)
  })

  it('terminates exactly the worker with the given worker id', () => {
    const pool = setup()
    const poolB = { filename: '/pool-b/worker.js', cwd: '/pool-b' }
    const workerA = pool.create(7)
    const workerB = pool.create(8, poolB)
    pool.ready(7)
    pool.ready(8)

    pool.terminate(8, poolB)

    expect(workerB.terminate).toHaveBeenCalledTimes(1)
    expect(workerA.terminate).not.toHaveBeenCalled()
  })
})
