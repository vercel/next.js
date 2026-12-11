const threads = require('node:worker_threads')

if (threads.isMainThread) {
  const ready = new SharedArrayBuffer(4)
  let firstEntrypoint

  threads.Worker = class extends threads.Worker {
    constructor(filename, options) {
      if (options?.workerData?.bindingPath) {
        firstEntrypoint ??= filename
        options = {
          ...options,
          workerData: {
            ...options.workerData,
            ready,
            waitForOtherPool: filename === firstEntrypoint,
          },
        }
      }
      super(filename, options)
    }
  }
} else if (threads.workerData?.ready) {
  const { bindingPath, ready, waitForOtherPool } = threads.workerData
  const binding = require(bindingPath)
  const workerCreated = binding.workerCreated
  const state = new Int32Array(ready)

  // Force a worker from the other transform pool to acknowledge first.
  binding.workerCreated = (id) => {
    if (waitForOtherPool && Atomics.wait(state, 0, 0, 10_000) === 'timed-out') {
      throw new Error('The other transform pool did not start')
    }
    workerCreated(id)
    if (!waitForOtherPool) {
      Atomics.store(state, 0, 1)
      Atomics.notify(state, 0)
    }
  }
}
