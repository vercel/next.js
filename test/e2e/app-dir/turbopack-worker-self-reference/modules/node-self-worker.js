import { Worker, parentPort, workerData } from 'node:worker_threads'
import { nodeWorkerValue } from './node-worker-only'

// A worker thread that spawns another instance of itself once. The nested
// instance reports a value from a module only the worker thread uses.
if (workerData.depth < 2) {
  const child = new Worker(new URL('./node-self-worker.js', import.meta.url), {
    workerData: { depth: workerData.depth + 1 },
  })
  child.once('message', (message) => {
    parentPort.postMessage(`${message}|parent:${workerData.depth}`)
    child.terminate()
  })
  child.once('error', (error) => {
    throw error
  })
} else {
  parentPort.postMessage(`nested:${nodeWorkerValue}:${workerData.depth}`)
}
