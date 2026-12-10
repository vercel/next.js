import { Worker } from 'worker_threads'

// Keyed by creation id. Creation ids are unique across all pools and never
// reused, so they identify a worker for its whole lifetime.
const loaderWorkers = new Map<number, Worker>()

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

      let worker: Worker
      try {
        worker = new Worker(/* turbopackIgnore: true*/ filename, {
          workerData: {
            bindingPath,
            cwd,
            // The worker identifies itself with it.
            creationId,
          },
        })
      } catch (error) {
        bindings.workerCreationFailed(creationId, describeError(error))
        return
      }

      // This will cause handing when run in jest worker, but not as a first level thread of nodejs thread
      // worker.unref()

      loaderWorkers.set(creationId, worker)

      // Until the worker reports itself as ready, its creation waits for it.
      // Report a failure before that, so the creation fails instead of waiting
      // forever. Returns false for a worker that is already ready.
      const reportCreationFailure = (reason: string) => {
        if (!bindings.workerCreationFailed(creationId, reason)) {
          return false
        }
        loaderWorkers.delete(creationId)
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
    ({ creationId }) => {
      loaderWorkers.get(creationId)?.terminate()
      loaderWorkers.delete(creationId)
    }
  )
}
