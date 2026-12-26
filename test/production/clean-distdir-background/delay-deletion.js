// Loaded by next.config.js, i.e. before `next build` cleans the distDir. Makes
// the worker thread that deletes the previous build output wait first, so that
// a build step that doesn't wait for the deletion reliably sees the old output.
const workerThreads = require('node:worker_threads')

const DELAY_MS = 10_000

const OriginalWorker = workerThreads.Worker
workerThreads.Worker = class Worker extends OriginalWorker {
  constructor(source, options) {
    if (options?.eval && /_for_deletion_$/.test(options.workerData?.path)) {
      console.log('delaying background deletion')
      source = `Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ${DELAY_MS});\n${source}`
    }
    super(source, options)
  }
}
