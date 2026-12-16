const { Worker, parentPort, workerData } = require('node:worker_threads')

// A worker thread that spawns another instance of itself until it reaches
// MAX_DEPTH, then reports the chain of depths back to the main thread.
const MAX_DEPTH = 3
const { depth } = workerData

if (depth < MAX_DEPTH) {
  const child = new Worker(__filename, { workerData: { depth: depth + 1 } })
  child.once('message', async (chain) => {
    parentPort.postMessage([depth, ...chain])
    await child.terminate()
  })
  child.once('error', (error) => {
    throw error
  })
} else {
  parentPort.postMessage([depth])
}
