import { Worker } from 'worker_threads'

const loaderWorkers: Record<string, Map<number, Worker>> = {}

function getPoolId(cwd: string, filename: string) {
  return `${cwd}:${filename}`
}

function describeError(error: unknown) {
  return error instanceof Error ? (error.stack ?? error.message) : String(error)
}

type LoaderWorkerBindings = Pick<
  typeof import('./generated-native'),
  'registerWorkerScheduler' | 'workerCreationFailed'
>

export async function runLoaderWorkerPool(
  bindings: LoaderWorkerBindings,
  bindingPath: string
) {
  bindings.registerWorkerScheduler(
    (creation) => {
      const {
        creationId,
        options: { filename, cwd },
      } = creation

      const poolId = getPoolId(cwd, filename)

      let worker: Worker
      try {
        worker = new Worker(/* turbopackIgnore: true*/ filename, {
          workerData: {
            bindingPath,
            cwd,
            // The worker reports it back once it is ready.
            creationId,
          },
        })
      } catch (error) {
        bindings.workerCreationFailed(creationId, describeError(error))
        return
      }

      // This will cause handing when run in jest worker, but not as a first level thread of nodejs thread
      // worker.unref()

      const workers =
        loaderWorkers[poolId] || (loaderWorkers[poolId] = new Map())

      // `worker.threadId` becomes -1 once the worker stops.
      const workerId = worker.threadId
      workers.set(workerId, worker)

      // Until the worker reports itself as ready, its creation waits for it.
      // Report a failure before that, so the creation fails instead of waiting
      // forever. Returns false for a worker that is already ready.
      const reportCreationFailure = (reason: string) => {
        if (!bindings.workerCreationFailed(creationId, reason)) {
          return false
        }
        workers.delete(workerId)
        return true
      }

      worker.on('error', (error) => {
        if (!reportCreationFailure(describeError(error))) {
          // Keep the behavior of a worker without an `error` listener.
          throw error
        }
      })
      worker.on('exit', (code) => {
        reportCreationFailure(`exited with code ${code} before it was ready`)
      })
    },
    (termination) => {
      const {
        options: { filename, cwd },
        workerId,
      } = termination

      const poolId = getPoolId(cwd, filename)
      const workers = loaderWorkers[poolId]
      workers.get(workerId)?.terminate()
      workers.delete(workerId)
    }
  )
}
