import { Worker } from 'node:worker_threads'

export function runWorker(): Promise<string> {
  return new Promise((resolve, reject) => {
    const worker = new Worker(new URL('./worker.js', import.meta.url))
    worker.once('message', (message: string) => {
      resolve(message)
      worker.terminate()
    })
    worker.once('error', reject)
  })
}
