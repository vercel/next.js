import type { HmrMessageSentToBrowser } from '../../../server/dev/hot-reloader-types'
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

let reportedInitialConnectionFailure = false

/**
 * Called when the HMR WebSocket fails before it has ever connected in this
 * page. The browser only reports a generic handshake error, and the dev server
 * rejects connections from hosts it doesn't allow (cross-origin protection)
 * with nothing more than a terminal warning, so point developers at the likely
 * cause. Logs at most once per page load.
 */
export function reportInitialHmrConnectionFailure() {
  if (reportedInitialConnectionFailure) {
    return
  }
  reportedInitialConnectionFailure = true

  console.error(
    '[HMR] Could not connect to the Next.js dev server. Hot reloading and other dev features will not work.\n\n' +
      `If the dev server is running, it may be blocking dev resources requested from this page's host "${window.location.hostname}" for safety. ` +
      'Check the dev server terminal for a "Blocked cross-origin request" warning. ' +
      'To allow this host, add it to "allowedDevOrigins" in next.config.js and restart the dev server.\n\n' +
      `Read more: ${ALLOWED_DEV_ORIGINS_BUNDLED_DOC} (docs for your installed version) or ${ALLOWED_DEV_ORIGINS_DOC_URL}`
  )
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
