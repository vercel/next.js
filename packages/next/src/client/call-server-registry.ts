// Every page decodes Flight responses, and the Flight client needs a
// `callServer` function to attach to the server references it finds in them.
// Most pages never receive one, so that function must not link the code that
// runs a Server Action. Instead, it forwards to an implementation that is
// installed by './components/server-action-support', which is only bundled for
// routes that have Server Actions.
//
// This module must not import the implementation, directly or indirectly.

import { InvariantError } from '../shared/lib/invariant-error'

type CallServer = (actionId: string, actionArgs: any[]) => Promise<unknown>

let installedCallServer: CallServer | null = null

export function installCallServer(implementation: CallServer): CallServer {
  installedCallServer = implementation
  return implementation
}

export async function callServer(
  actionId: string,
  actionArgs: any[]
): Promise<unknown> {
  if (installedCallServer === null) {
    throw new InvariantError(
      'A Server Action was called on a page that has no support for Server Actions.'
    )
  }
  return installedCallServer(actionId, actionArgs)
}
