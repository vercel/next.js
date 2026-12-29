/* oxlint-disable import-js/no-extraneous-dependencies */
import { registerServerReference as registerServerReferenceImpl } from 'react-server-dom-webpack/server'
import { ServerActionSupport } from '../../../../client/components/server-action-support'

// A route whose server modules register a server reference can pass it to the
// client, so its client bundle needs support for calling it. This client
// reference is what makes the bundlers include that support. It must be used
// from inside this function: an unused import would be dropped, and a use at
// module scope would keep it when no reference is registered.
export function registerServerReference<T extends Function>(
  reference: T,
  id: string,
  exportName: string | null
): T {
  if (!ServerActionSupport) {
    throw new Error('Invariant: The Server Action client module is missing.')
  }
  return registerServerReferenceImpl(reference, id, exportName)
}
