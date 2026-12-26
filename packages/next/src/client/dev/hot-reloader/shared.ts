import type { EcmascriptModuleEntry } from '../../../build/swc/types'
import {
  HMR_MESSAGE_SENT_TO_BROWSER,
  type HmrMessageSentToBrowser,
} from '../../../server/dev/hot-reloader-types'
import { InvariantError } from '../../../shared/lib/invariant-error'
import {
  ALLOWED_DEV_ORIGINS_BUNDLED_DOC,
  ALLOWED_DEV_ORIGINS_DOC_URL,
} from '../../../shared/lib/allowed-dev-origins-docs'

export const REACT_REFRESH_FULL_RELOAD =
  '[Fast Refresh] performing full reload\n\n' +
  "Fast Refresh will perform a full reload when you edit a file that's imported by modules outside of the React rendering tree.\n" +
  'You might have a file which exports a React component but also exports a value that is imported by a non-React component file.\n' +
  'Consider migrating the non-React component export to a separate file and importing it into both files.\n\n' +
  'It is also possible the parent component of the component you edited is a class component, which disables Fast Refresh.\n' +
  'Fast Refresh requires at least one parent function component in your React tree.'

export const REACT_REFRESH_FULL_RELOAD_FROM_ERROR =
  '[Fast Refresh] performing full reload because your application had an unrecoverable error'

// Keep the dictionary local to this ordered socket. Expand references before
// the runtime filters out updates for resources this tab hasn't subscribed to.
export function createHmrMessageParser(): (
  data: string
) => HmrMessageSentToBrowser {
  if (!process.env.TURBOPACK) return JSON.parse

  const seen = new Map<string, EcmascriptModuleEntry>()
  return (data) => {
    const message: HmrMessageSentToBrowser = JSON.parse(data)
    if (message.type === HMR_MESSAGE_SENT_TO_BROWSER.BUILT) seen.clear()
    if (
      message.type !== HMR_MESSAGE_SENT_TO_BROWSER.TURBOPACK_MESSAGE ||
      !Array.isArray(message.data)
    ) {
      return message
    }

    for (const update of message.data) {
      if (update.type !== 'partial' || !update.instruction.merged) continue
      for (const group of update.instruction.merged) {
        if (!group.entries) continue
        for (const id of Object.keys(group.entries)) {
          const entry = group.entries[id]
          if (typeof entry === 'string') {
            const previous = seen.get(id)
            if (!previous) {
              throw new InvariantError('Missing shared Turbopack module entry')
            }
            group.entries[id] = { ...previous, url: entry }
          } else {
            seen.set(id, entry)
          }
        }
      }
    }
    return message
  }
}

let reportedInitialConnectionFailure = false

/**
 * Called when the HMR WebSocket fails before it has ever connected in this
 * page. The browser only reports a generic handshake error, and the dev server
 * rejects connections from hosts it doesn't allow (cross-origin protection)
 * with nothing more than a terminal warning, so point developers at the cause.
 *
 * The socket can also fail for other reasons: a proxy or tunnel that doesn't
 * forward WebSocket upgrades, or a dev server that restarts while the page
 * loads. JavaScript can't read the status of a failed handshake, so this asks
 * the dev server over HTTP. A request the server blocks for its origin gets a
 * 403; only then is this reported as an error naming `allowedDevOrigins`.
 * Anything else is a warning that doesn't name a cause. Reports at most once
 * per page load.
 */
export function reportInitialHmrConnectionFailure(socketUrl: string) {
  if (reportedInitialConnectionFailure) {
    return
  }
  reportedInitialConnectionFailure = true

  const readMore = `Read more: ${ALLOWED_DEV_ORIGINS_BUNDLED_DOC} (docs for your installed version) or ${ALLOWED_DEV_ORIGINS_DOC_URL}`

  isBlockedByDevServer(socketUrl).then((blocked) => {
    if (blocked) {
      console.error(
        '[HMR] Could not connect to the Next.js dev server. Hot reloading and other dev features will not work.\n\n' +
          `The dev server is blocking dev resources requested from this page's host "${window.location.hostname}" for safety. ` +
          'To allow this host, add it to "allowedDevOrigins" in next.config.js and restart the dev server.\n\n' +
          readMore
      )
    } else {
      console.warn(
        '[HMR] Could not connect to the Next.js dev server. Hot reloading and other dev features will not work until it connects.\n\n' +
          'Check that the dev server is running and that anything between it and this page (a proxy or tunnel) forwards WebSocket connections.'
      )
    }
  })
}

/**
 * Whether the dev server rejects dev resource requests from this page's origin.
 * A POST always carries an `Origin` header, like the WebSocket handshake does,
 * so the server applies the same check to it.
 */
async function isBlockedByDevServer(socketUrl: string): Promise<boolean> {
  try {
    const response = await fetch(socketUrl.replace(/^ws/, 'http'), {
      method: 'POST',
      cache: 'no-store',
    })
    return response.status === 403
  } catch {
    // The server is unreachable, or it is on another origin and the response
    // can't be read.
    return false
  }
}

export function reportInvalidHmrMessage(
  message: HmrMessageSentToBrowser | MessageEvent<unknown>,
  err: unknown
) {
  console.warn(
    '[HMR] Invalid message: ' +
      JSON.stringify(message) +
      '\n' +
      ((err instanceof Error && err?.stack) || '')
  )
}
