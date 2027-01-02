/**
 * The message protocol between a `"use worker"` proxy on the calling thread
 * and the worker that hosts the real module.
 *
 * Every message is tagged with `USE_WORKER_MESSAGE_KEY` so that it can be told
 * apart from messages that user code inside the worker module sends itself.
 */
export const USE_WORKER_MESSAGE_KEY = '__next_use_worker__'

export type SerializedWorkerError =
  | { isError: true; name: string; message: string; stack: string | undefined }
  | { isError: false; value: unknown }

/** worker -> caller: the module finished evaluating and can receive calls. */
export type WorkerReadyMessage = {
  [USE_WORKER_MESSAGE_KEY]: 'ready'
}

/** caller -> worker: invoke the export `name` with `args`. */
export type WorkerCallMessage = {
  [USE_WORKER_MESSAGE_KEY]: 'call'
  id: number
  name: string
  args: unknown[]
}

/** worker -> caller: the call `id` settled. */
export type WorkerResultMessage = {
  [USE_WORKER_MESSAGE_KEY]: 'result'
  id: number
} & ({ ok: true; value: unknown } | { ok: false; error: SerializedWorkerError })

export type WorkerMessage =
  | WorkerReadyMessage
  | WorkerCallMessage
  | WorkerResultMessage

export function isWorkerMessage(data: unknown): data is WorkerMessage {
  return (
    typeof data === 'object' &&
    data !== null &&
    typeof (data as Record<string, unknown>)[USE_WORKER_MESSAGE_KEY] ===
      'string'
  )
}
