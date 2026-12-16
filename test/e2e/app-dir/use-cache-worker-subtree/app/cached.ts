import { runWorker } from './run-worker'

// A cached function whose module subtree contains a `new Worker(...)` edge.
export async function getWorkerResult() {
  'use cache'
  return runWorker()
}
