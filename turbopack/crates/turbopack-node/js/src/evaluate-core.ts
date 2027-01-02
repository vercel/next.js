// The evaluation protocol shared by the child process and worker thread
// runtimes (`child_process/evaluate.ts` and `worker_thread/evaluate.ts`). The
// runtimes differ in how they transport messages, start up, and handle errors
// that end the runtime, so those parts, including how their channels send
// messages, stay in the runtimes. Keep the message types in sync with
// `EvalJavaScriptIncomingMessage` and `EvalJavaScriptOutgoingMessage` in
// `src/evaluate.rs`.

import { structuredError, type StructuredError } from './error'
import type { Channel } from './types'

/** A message from Rust to the runtime. */
export type EvaluateIncomingMessage =
  | {
      type: 'evaluate'
      args: string[]
    }
  | ResultMessage

type ResultMessage = {
  type: 'result'
  id: number
  error?: string | null
  data?: any
}

/** A message from the runtime to Rust. */
export type EvaluateOutgoingMessage =
  | {
      type: 'end'
      data: string | undefined
      duration: number
    }
  | {
      type: 'info'
      data: any
    }
  | {
      type: 'request'
      id: number
      data: any
    }
  | ({ type: 'error' } & StructuredError)
  // Only sent by worker threads, which report a `process.exit()` themselves.
  | {
      type: 'crash'
      message: string
    }

/** The module that is evaluated. */
export type EvaluateModule = {
  init?: () => Promise<void>
  default: (channel: Channel<any, any>, ...deserializedArgs: any[]) => any
}

export type EvaluateModuleFactory = () => Promise<EvaluateModule>

/** The `end` message for the value that an evaluation returned. */
export function endMessage(
  value: unknown,
  stringify: (value: unknown) => string
): EvaluateOutgoingMessage {
  return {
    type: 'end',
    data: value === undefined ? undefined : stringify(value),
    duration: 0,
  }
}

/** The `error` message for an error that ended an evaluation. */
export function errorMessage(error: unknown): EvaluateOutgoingMessage {
  return {
    type: 'error',
    ...structuredError(error as Error),
  }
}

/** The `info` message for an info sent by an evaluation. */
export function infoMessage(data: unknown): EvaluateOutgoingMessage {
  return { type: 'info', data }
}

/** The `request` message for a request sent by an evaluation. */
export function requestMessage(
  id: number,
  data: unknown
): EvaluateOutgoingMessage {
  return { type: 'request', id, data }
}

type PendingRequest = {
  resolve: (data: unknown) => void
  reject: (error: Error) => void
}

/**
 * The requests that evaluations sent to Rust and that wait for their result.
 * Request ids are unique within a runtime.
 */
export class PendingRequests {
  private nextId = 1
  private requests = new Map<number, PendingRequest>()

  /**
   * @param scheduleReject Runs the rejection of a request whose result is an
   *   error, e.g. right away or in a later macrotask.
   */
  constructor(private scheduleReject: (reject: () => void) => void) {}

  /** Registers a new request, and returns its id and its result. */
  create(): { id: number; result: Promise<unknown> } {
    const id = this.nextId++
    const result = new Promise<unknown>((resolve, reject) => {
      this.requests.set(id, { resolve, reject })
    })
    return { id, result }
  }

  /**
   * Settles the request that a `result` message is for. A result for an
   * unknown request is ignored.
   */
  settle(message: ResultMessage) {
    const request = this.requests.get(message.id)
    if (!request) {
      return
    }
    this.requests.delete(message.id)
    if (message.error) {
      const error = message.error
      this.scheduleReject(() => request.reject(new Error(error)))
    } else {
      request.resolve(message.data)
    }
  }
}

/**
 * Handles a message from Rust: queues an evaluation with `evaluate`, or
 * settles the request that a result is for.
 */
export function dispatchIncomingMessage(
  message: EvaluateIncomingMessage,
  requests: PendingRequests,
  evaluate: (args: string[]) => void,
  unexpected: (type: unknown) => void
) {
  switch (message.type) {
    case 'evaluate': {
      evaluate(message.args)
      break
    }
    case 'result': {
      requests.settle(message)
      break
    }
    default: {
      unexpected((message as { type: unknown }).type)
    }
  }
}

/**
 * Runs evaluations one at a time, in the order they were pushed. `evaluate`
 * must handle its errors: nothing else awaits it.
 *
 * The first evaluation of an idle queue starts synchronously within `push`.
 * Rust only sends an evaluation to a runtime that has no running one, so the
 * queue normally holds at most one evaluation.
 */
export function createEvaluationQueue<T>(evaluate: (item: T) => Promise<void>) {
  const queue: T[] = []
  let isRunning = false

  const drain = async () => {
    while (queue.length > 0) {
      await evaluate(queue.shift()!)
    }
    isRunning = false
  }

  return {
    push(item: T) {
      queue.push(item)
      if (!isRunning) {
        isRunning = true
        drain()
      }
    },
  }
}
