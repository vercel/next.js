import { Worker } from 'worker_threads'

// Keyed by worker id. Worker ids are unique across all pools and never reused.
const loaderWorkers = new Map<number, Worker>()

function describeError(error: unknown) {
  return error instanceof Error ? (error.stack ?? error.message) : String(error)
}

type LoaderWorkerBindings = Pick<
  typeof import('./generated-native'),
  'registerWorkerScheduler' | 'workerCreationFailed' | 'workerExited'
>

export async function runLoaderWorkerPool(
  bindings: LoaderWorkerBindings,
  bindingPath: string
) {
  bindings.registerWorkerScheduler(
    (creation) => {
      const {
        workerId,
        options: { filename, cwd },
      } = creation

      let worker: Worker
      try {
        worker = new Worker(/* turbopackIgnore: true*/ filename, {
          workerData: {
            bindingPath,
            cwd,
            // The worker identifies itself with it.
            workerId,
          },
        })
      } catch (error) {
        bindings.workerCreationFailed(workerId, describeError(error))
        return
      }

      // This will cause handing when run in jest worker, but not as a first level thread of nodejs thread
      // worker.unref()

      loaderWorkers.set(workerId, worker)

      // Until the worker reports itself as ready, its creation waits for it.
      // Report a failure before that, so the creation fails instead of waiting
      // forever. Returns false for a worker that is already ready.
      const reportCreationFailure = (reason: string) => {
        if (!bindings.workerCreationFailed(workerId, reason)) {
          return false
        }
        loaderWorkers.delete(workerId)
        return true
      }

      worker.on('error', (error) => {
        if (!reportCreationFailure(describeError(error))) {
          // Keep the behavior of a worker without an `error` listener.
          throw error
        }
      })
      worker.on('exit', (code) => {
        if (
          reportCreationFailure(`exited with code ${code} before it was ready`)
        ) {
          return
        }
        // A ready worker that exits on its own, e.g. by calling
        // `process.exit()`, must not be used anymore. A terminated worker is
        // no longer tracked, so its exit is ignored.
        if (loaderWorkers.get(workerId) === worker) {
          loaderWorkers.delete(workerId)
          bindings.workerExited(workerId)
        }
      })
    },
    ({ workerId }) => {
      loaderWorkers.get(workerId)?.terminate()
      loaderWorkers.delete(workerId)
    }
  )
}
