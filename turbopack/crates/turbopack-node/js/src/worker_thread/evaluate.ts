import { workerData } from 'worker_threads'
import { getProperError } from '../error'
import {
  createEvaluationQueue,
  dispatchIncomingMessage,
  endMessage,
  errorMessage,
  infoMessage,
  PendingRequests,
  requestMessage,
  type EvaluateIncomingMessage,
  type EvaluateModule,
  type EvaluateModuleFactory,
  type EvaluateOutgoingMessage,
} from '../evaluate-core'
import type { Channel } from '../types'
import { Binding, TEXT_ENCODER, TEXT_DECODER } from './taskChannel'

if (!workerData.hasOwnProperty('bindingPath')) {
  throw new Error('bindingPath not set in loader worker thread')
}
if (typeof workerData.workerId !== 'number') {
  throw new Error('workerId not set in loader worker thread')
}

const binding: Binding = require(
  /* turbopackIgnore: true */ workerData.bindingPath
)

// Identifies this worker for its whole lifetime.
const workerId: number = workerData.workerId

// Hands this worker to the request that created it.
binding.workerCreated(workerId)

// The task that is currently being evaluated, so errors that escape it (an
// unhandled rejection, a throw from a timer, or `process.exit()`) can be
// reported for that task. Without this the worker dies or the error is lost,
// and Turbopack waits for a response that never arrives.
let currentTaskId: number | undefined

function sendTaskMessage(taskId: number, message: EvaluateOutgoingMessage) {
  // `sendTaskMessage` is synchronous, so the message is delivered even if the
  // worker exits right after.
  binding.sendTaskMessage({
    taskId,
    data: TEXT_ENCODER.encode(JSON.stringify(message)),
  })
}

function reportEscapedError(err: unknown) {
  const error = getProperError(err)
  if (currentTaskId === undefined) {
    console.error(error)
    return
  }
  const taskId = currentTaskId
  currentTaskId = undefined
  sendTaskMessage(taskId, errorMessage(error))
}

process.on('uncaughtException', reportEscapedError)
process.on('unhandledRejection', reportEscapedError)

const originalExit = process.exit
process.exit = function exit(code?: number | string | null) {
  if (currentTaskId !== undefined) {
    const taskId = currentTaskId
    currentTaskId = undefined
    const exitCode = code ?? process.exitCode ?? 0
    sendTaskMessage(taskId, {
      type: 'crash',
      message: `process.exit(${exitCode}) was called in a Node.js worker thread`,
    })
  }
  return originalExit.call(process, code)
} as typeof process.exit

// Rejecting in the next macrotask lets callers that attach their rejection
// handlers late (e.g. sass-loader, which tries to resolve many possible
// dependencies) register them first. Otherwise the rejection is unhandled,
// which is reported as an error of the task.
const requests = new PendingRequests((reject) => setTimeout(reject, 0))

/** The channel of the task `taskId`. */
function taskChannel(taskId: number): Channel<any, any> {
  return {
    async sendInfo(message: any) {
      return await sendTaskMessage(taskId, infoMessage(message))
    },
    async sendRequest(message: any) {
      const { id, result } = requests.create()
      sendTaskMessage(taskId, requestMessage(id, message))
      return await result
    },
    async sendError(error: Error) {
      try {
        await sendTaskMessage(taskId, errorMessage(error))
      } catch (err) {
        // There's nothing we can do about errors that happen after this point, we can't tell anyone
        // about them.
        console.error('failed to send error back to rust:', err)
      }
    },
  }
}

export const run = async (moduleFactory: EvaluateModuleFactory) => {
  let getValue: EvaluateModule['default']

  const queue = createEvaluationQueue(
    async ({ taskId, args }: { taskId: number; args: string[] }) => {
      currentTaskId = taskId
      try {
        if (typeof getValue !== 'function') {
          const module = await moduleFactory()
          if (typeof module.init === 'function') {
            await module.init()
          }
          getValue = module.default
        }
        const value = await getValue(taskChannel(taskId), ...args)
        if (currentTaskId === taskId) {
          currentTaskId = undefined
          await sendTaskMessage(taskId, endMessage(value, JSON.stringify))
        }
      } catch (err) {
        if (currentTaskId === taskId) {
          currentTaskId = undefined
          await sendTaskMessage(taskId, errorMessage(err))
        }
      }
      if (currentTaskId === taskId) {
        currentTaskId = undefined
      }
    }
  )

  while (true) {
    const message = await binding.recvTaskMessageInWorker(workerId)
    if (message === null) {
      // This worker was terminated.
      return
    }
    const { taskId, data: msg_data } = message

    const msg_str = TEXT_DECODER.decode(msg_data)
    const msg = JSON.parse(msg_str) as EvaluateIncomingMessage

    dispatchIncomingMessage(
      msg,
      requests,
      (args) => queue.push({ taskId, args }),
      (type) => console.error('unexpected message type', type)
    )
  }
}
