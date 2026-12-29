// This file must be bundled in the app's client layer, it shouldn't be directly
// imported by the server.

import { createServerReference as createServerReferenceBase } from '../../../../client/flight-client-decoder'
import { preloadServerActionReducer } from '../../../../client/components/router-reducer/load-server-action-reducer'

export { callServer } from 'next/dist/client/app-call-server'
export { findSourceMapURL } from 'next/dist/client/app-find-source-map-url'

// A wrapper to let the Flight client create the server reference and warm the
// lazy server-action-reducer + Flight encodeReply chunk on pages that use
// Server Actions, avoiding an extra round-trip when the action is invoked.
// See also: https://github.com/facebook/react/pull/26632
export function createServerReference(
  ...args: Parameters<typeof createServerReferenceBase>
): ReturnType<typeof createServerReferenceBase> {
  if (typeof window !== 'undefined') {
    preloadServerActionReducer()
  }
  return createServerReferenceBase(...args)
}
