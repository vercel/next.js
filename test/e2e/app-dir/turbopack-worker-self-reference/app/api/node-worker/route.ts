import { Worker } from 'node:worker_threads'

// Runs a worker thread that spawns itself once and returns a value from a
// module that only the worker thread uses.
export async function GET() {
  const result = await new Promise<string>((resolve, reject) => {
    const worker = new Worker(
      new URL('../../../modules/node-self-worker.js', import.meta.url),
      { workerData: { depth: 1 } }
    )
    worker.once('message', (message: string) => {
      resolve(message)
      worker.terminate()
    })
    worker.once('error', reject)
  })
  return new Response(result)
}
