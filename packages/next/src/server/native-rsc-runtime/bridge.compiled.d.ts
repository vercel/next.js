// The bridge's entry, as its Node bundle sees it: the engine's opaque request and
// response are Node's.
import type { IncomingMessage, ServerResponse } from 'node:http'
import type { RouteRenderer } from '../../native-rsc-runtime/interface/renderer'

export function handle(
  renderer: RouteRenderer,
  req: IncomingMessage,
  res: ServerResponse
): Promise<void>
