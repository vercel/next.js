import { retry } from 'next-test-utils'
import WebSocket from 'ws'
import type { RuntimeErrorStateMessage } from 'next/dist/server/dev/hot-reloader-types'

export async function observe(url: string) {
  const socket = new WebSocket(`${url.replace(/^http/, 'ws')}/_next/hmr`)
  const messages: RuntimeErrorStateMessage[] = []
  await new Promise<void>((resolve, reject) => {
    socket.once('error', reject)
    socket.on('message', (data) => {
      let message
      try {
        message = JSON.parse(data.toString())
      } catch {
        return
      }
      if (message.type === 'runtimeErrors') {
        messages.push(message)
      }
      if (message.type === 'sync') {
        resolve()
      }
    })
  })
  return { messages, socket, close: () => socket.terminate() }
}

export async function waitForError(
  observer: Awaited<ReturnType<typeof observe>>,
  pathname: string,
  message: string,
  boundary: string | undefined,
  fatal = boundary === 'default-global' || boundary === 'custom-global'
) {
  let found: RuntimeErrorStateMessage | undefined
  await retry(() => {
    found = observer.messages.find(
      (state) =>
        state.pathname === pathname &&
        state.errors.some(
          (error) =>
            error.message === message &&
            error.fatal === fatal &&
            (boundary === undefined
              ? error.boundary === undefined
              : error.boundary?.kind === boundary)
        )
    )
    expect(found).toBeDefined()
  })
  return found!
}
