import { logQueue } from '../../../../next-devtools/userspace/app/forward-logs'
import {
  HMR_MESSAGE_SENT_TO_BROWSER,
  type HmrMessageSentToBrowser,
} from '../../../../server/dev/hot-reloader-types'
import { getSocketUrl } from '../get-socket-url'
import { WEB_SOCKET_MAX_RECONNECTIONS } from '../../../../lib/constants'
import { reportInitialHmrConnectionFailure } from '../shared'

let source: WebSocket
const pendingTraceMessages: string[] = []
let pendingTraceCharacters = 0

type MessageCallback = (message: HmrMessageSentToBrowser) => void

const messageCallbacks: Array<MessageCallback> = []

export function addMessageListener(callback: MessageCallback) {
  messageCallbacks.push(callback)
}

export function sendMessage(data: string) {
  if (!source || source.readyState !== source.OPEN) return
  return source.send(data)
}

export function sendTraceMessage(data: string) {
  if (source && source.readyState === source.OPEN) {
    sendMessage(data)
  } else if (
    !hasConnected &&
    pendingTraceMessages.length < 32 &&
    pendingTraceCharacters + data.length <= 64 * 1024
  ) {
    // Hydration can finish before the initial HMR handshake.
    pendingTraceMessages.push(data)
    pendingTraceCharacters += data.length
  }
}

let reconnections = 0
let hasConnected = false
let reloading = false
let serverSessionId: number | null = null

export function connectHMR(options: { path: string; assetPrefix: string }) {
  let timer: ReturnType<typeof setTimeout>

  function init() {
    if (source) source.close()

    const socketUrl = `${getSocketUrl(options.assetPrefix)}${options.path}`

    function handleOnline() {
      hasConnected = true
      for (const data of pendingTraceMessages.splice(0)) sendMessage(data)
      pendingTraceCharacters = 0
      logQueue.onSocketReady(source)
      reconnections = 0
      window.console.log('[HMR] connected')
    }

    function handleMessage(event: MessageEvent<string>) {
      // While the page is reloading, don't respond to any more messages.
      // On reconnect, the server may send an empty list of changes if it was restarted.
      if (reloading) {
        return
      }

      const message: HmrMessageSentToBrowser = JSON.parse(event.data)

      if (message.type === HMR_MESSAGE_SENT_TO_BROWSER.TURBOPACK_CONNECTED) {
        if (
          serverSessionId !== null &&
          serverSessionId !== message.data.sessionId
        ) {
          // Either the server's session id has changed and it's a new server, or
          // it's been too long since we disconnected and we should reload the page.
          // There could be 1) unhandled server errors and/or 2) stale content.
          // Perform a hard reload of the page.
          window.location.reload()

          reloading = true
          return
        }

        serverSessionId = message.data.sessionId
      }

      for (const messageCallback of messageCallbacks) {
        messageCallback(message)
      }
    }

    function handleDisconnect() {
      source.onerror = null
      source.onclose = null
      source.close()
      reconnections++

      if (!hasConnected) {
        reportInitialHmrConnectionFailure(socketUrl)
      }
      // After WEB_SOCKET_MAX_RECONNECTIONS reconnects we'll want to reload the page as it indicates the dev server is no longer running.
      if (reconnections > WEB_SOCKET_MAX_RECONNECTIONS) {
        reloading = true
        window.location.reload()
        return
      }

      clearTimeout(timer)
      // Try again after 5 seconds
      timer = setTimeout(init, reconnections > 5 ? 5000 : 1000)
    }

    source = new window.WebSocket(socketUrl)
    source.onopen = handleOnline
    source.onerror = handleDisconnect
    source.onclose = handleDisconnect
    source.onmessage = handleMessage
  }

  function handleVisibilityChange() {
    if (
      document.visibilityState === 'visible' &&
      source.readyState !== WebSocket.OPEN
    ) {
      reconnections = 0
      clearTimeout(timer)
      init()
    }
  }

  function handleOnlineEvent() {
    if (source.readyState !== WebSocket.OPEN) {
      reconnections = 0
      clearTimeout(timer)
      init()
    }
  }

  document.addEventListener('visibilitychange', handleVisibilityChange)
  window.addEventListener('online', handleOnlineEvent)

  init()
}
