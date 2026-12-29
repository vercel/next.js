'use client'

// Loads and installs the client router's support for Server Actions. This is
// bundled only for routes that can call one:
//
// - Client modules that import a Server Action reach this module through
//   'private-next-rsc-action-client-wrapper'.
// - Server modules that define one reach it through
//   'private-next-rsc-server-reference'. That covers actions which the client
//   only receives as a prop, and never imports. In this case the server renders
//   <ServerActionSupport /> into each segment (see
//   server/app-render/server-action-support.ts), so the module has evaluated by
//   the time any component in that segment has hydrated.
//
// The bundlers and the server find this module by its path. When you move it,
// also update SERVER_ACTION_SUPPORT_MODULE in lib/constants.ts.

import { callServer as callServerImpl } from '../app-call-server'
import { installCallServer } from '../call-server-registry'

// This must not re-export the implementation directly. Bundlers would resolve
// an import of it to the original module, and then skip the installation. An
// action that is imported by the client can return another action, which is
// called through the registry.
export const callServer = installCallServer(callServerImpl)

export function ServerActionSupport(): null {
  return null
}
