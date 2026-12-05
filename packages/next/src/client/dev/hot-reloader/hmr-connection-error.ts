import { dispatcher } from 'next/dist/compiled/next-devtools'

const ALLOWED_DEV_ORIGINS_DOCS =
  'https://nextjs.org/docs/app/api-reference/config/next-config-js/allowedDevOrigins'

let reported = false
// App Router hydrates `<html>` and `<body>`. Opening the overlay locks the
// body's scroll by changing its style, which would cause a hydration mismatch
// if it happened before hydration. Pages Router doesn't hydrate `<body>`.
let waitForHydration = false
let openOverlayWhenHydrated = false

/** App Router: open the overlay only after the root hydrated. */
export function deferHmrConnectionErrorUntilHydrated(): void {
  waitForHydration = true
}

/** App Router: called once the root hydrated. */
export function onAppHydrated(): void {
  waitForHydration = false
  if (openOverlayWhenHydrated) {
    openOverlayWhenHydrated = false
    dispatcher.openErrorOverlay()
  }
}

// Keep both messages short: the overlay collapses messages taller than 200px
// behind "Show More", which would hide the fix and the docs link.
function getHmrConnectionErrorMessage(
  blockedDevOriginHost: string | undefined
): string {
  if (blockedDevOriginHost !== undefined) {
    return [
      `Next.js couldn't connect to the HMR WebSocket from "${blockedDevOriginHost}", likely because this host isn't in "allowedDevOrigins". Fast Refresh won't work until it connects.`,
      "Dev resources are only available to trusted origins, so other websites can't access them through your browser. Only add hosts you trust.",
      `To allow this host, add allowedDevOrigins: ['${blockedDevOriginHost}'] to next.config.js and restart the dev server.`,
      `Read more: ${ALLOWED_DEV_ORIGINS_DOCS}`,
    ].join('\n')
  }

  return [
    "Next.js couldn't connect to the HMR WebSocket, so Fast Refresh and other live updates won't work.",
    'A proxy or tunnel in front of the dev server may not forward WebSocket upgrades, or this host may not be in "allowedDevOrigins". Check the dev server output for a blocked cross-origin request.',
    `Read more: ${ALLOWED_DEV_ORIGINS_DOCS}`,
  ].join('\n')
}

/**
 * Shows a dev overlay error explaining that the HMR WebSocket couldn't connect.
 * Call it only when the socket failed before it ever opened during this page
 * load. It reports at most once per page load.
 */
export function reportHmrConnectionFailure(): void {
  if (reported) {
    return
  }
  reported = true

  const error = new Error(
    getHmrConnectionErrorMessage(self.__next_blocked_dev_origin)
  )
  // The stack would only point at Next.js internals, which don't help.
  error.stack = `${error.name}: ${error.message}`
  dispatcher.onUnhandledError(error)
  // App Router collapses runtime errors into the issues badge by default. Open
  // the overlay, because nothing else would point to this setup problem.
  if (waitForHydration) {
    openOverlayWhenHydrated = true
  } else {
    dispatcher.openErrorOverlay()
  }
}
