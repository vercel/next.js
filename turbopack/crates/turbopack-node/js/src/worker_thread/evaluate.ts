import { workerData } from 'worker_threads'
import { getProperError, structuredError } from '../error'
import type { Channel } from '../types'
import { Binding, TaskChannel, TEXT_ENCODER, TEXT_DECODER } from './taskChannel'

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

function sendTaskMessage(taskId: number, message: object) {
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
  sendTaskMessage(taskId, { type: 'error', ...structuredError(error) })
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

export const run = async (
  moduleFactory: () => Promise<{
    init?: () => Promise<void>
    default: (channel: Channel<any, any>, ...deserializedArgs: any[]) => any
  }>
) => {
  let getValue: (channel: Channel<any, any>, ...deserializedArgs: any[]) => any

  let isRunning = false
  const queue: Array<{ taskId: number; args: string[] }> = []

  const run = async (taskId: number, args: string[]) => {
    currentTaskId = taskId
    try {
      if (typeof getValue !== 'function') {
        const module = await moduleFactory()
        if (typeof module.init === 'function') {
          await module.init()
        }
        getValue = module.default
      }
      const value = await getValue(new TaskChannel(binding, taskId), ...args)
      if (currentTaskId === taskId) {
        currentTaskId = undefined
        await binding.sendTaskMessage({
          taskId,
          data: TEXT_ENCODER.encode(
            JSON.stringify({
              type: 'end',
              data: value === undefined ? undefined : JSON.stringify(value),
              duration: 0,
            })
          ),
        })
      }
    } catch (err) {
      if (currentTaskId === taskId) {
        currentTaskId = undefined
        await binding.sendTaskMessage({
          taskId,
          data: TEXT_ENCODER.encode(
            JSON.stringify({
              type: 'error',
              ...structuredError(err as Error),
            })
          ),
        })
      }
    }
    if (currentTaskId === taskId) {
      currentTaskId = undefined
    }
    if (queue.length > 0) {
      const next = queue.shift()!
      run(next.taskId, next.args)
    } else {
      isRunning = false
    }
  }

  while (true) {
    const message = await binding.recvTaskMessageInWorker(workerId)
    if (message === null) {
      // This worker was terminated.
      return
    }
    const { taskId, data: msg_data } = message

    const msg_str = TEXT_DECODER.decode(msg_data)
    const msg = JSON.parse(msg_str) as
      | {
          type: 'evaluate'
          args: string[]
        }
      | {
          type: 'result'
          id: number
          error?: string
          data?: any
        }

    switch (msg.type) {
      case 'evaluate': {
        if (!isRunning) {
          isRunning = true
          run(taskId, msg.args)
        } else {
          queue.push({ taskId, args: msg.args })
        }
        break
      }
      case 'result': {
        const request = TaskChannel.requests.get(msg.id)
        if (request) {
          TaskChannel.requests.delete(msg.id)
          if (msg.error) {
            // Need to reject at next macro task queue, because some rejection callbacks is not registered when executing to here,
            // that will cause the error be propergated to schedule thread, then causing panic.
            // The situation always happen when using sass-loader, it will try to resolve many posible dependencies,
            // some of them may fail with error.
            setTimeout(() => request.reject(new Error(msg.error)), 0)
          } else {
            request.resolve(msg.data)
          }
        }
        break
      }
      default: {
        console.error('unexpected message type', (msg as any).type)
      }
    }
  }
}
