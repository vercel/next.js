import { IPC } from './index'
import type { Ipc as GenericIpc } from './index'

import type { Channel } from '../types'
import {
  createEvaluationQueue,
  dispatchIncomingMessage,
  endMessage,
  infoMessage,
  PendingRequests,
  requestMessage,
  type EvaluateIncomingMessage,
  type EvaluateModule,
  type EvaluateModuleFactory,
  type EvaluateOutgoingMessage,
} from '../evaluate-core'

type IpcIncomingMessage = EvaluateIncomingMessage
type IpcOutgoingMessage = EvaluateOutgoingMessage

const ipc = IPC as GenericIpc<IpcIncomingMessage, IpcOutgoingMessage>

export const run = async (moduleFactory: EvaluateModuleFactory) => {
  const requests = new PendingRequests((reject) => reject())
  const channel: Channel<any, any> = {
    sendInfo: (message: any) => ipc.send(infoMessage(message)),
    sendRequest: (message: any) => {
      const { id, result } = requests.create()
      return ipc.send(requestMessage(id, message)).then(() => result)
    },
    sendError: (error: Error) => {
      return ipc.sendError(error)
    },
  }

  // Initialize module and send ready message
  let getValue: EvaluateModule['default']
  try {
    const module = await moduleFactory()
    if (typeof module.init === 'function') {
      await module.init()
    }
    getValue = module.default
    await ipc.sendReady()
  } catch (err) {
    await ipc.sendReady()
    await ipc.sendError(err as Error)
  }

  const queue = createEvaluationQueue(async (args: string[]) => {
    try {
      const value = await getValue(channel, ...args)
      await ipc.send(
        endMessage(value, (value) => JSON.stringify(value, null, 2))
      )
    } catch (e) {
      // Ends this process.
      await ipc.sendError(e as Error)
    }
  })

  // Communication handling
  while (true) {
    const msg = await ipc.recv()
    dispatchIncomingMessage(
      msg,
      requests,
      (args) => queue.push(args),
      (type) => {
        console.error('unexpected message type', type)
        process.exit(1)
      }
    )
  }
}

export type { IpcIncomingMessage, IpcOutgoingMessage }
