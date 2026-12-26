import { withRequest as withRequestContext } from './context'
import { interceptFetch, reader } from './fetch'

const interceptedSymbol = Symbol.for('next.testmode.intercepted')

export function interceptTestApis(): () => void {
  // With a Node.js proxy, the server has already intercepted `fetch` in this
  // process (see `server.ts`). Wrapping it a second time would make the outer
  // wrapper lose the test context, which is only set up for the inner one.
  const globalState = globalThis as { [interceptedSymbol]?: boolean }
  if (globalState[interceptedSymbol] === true) {
    return () => {}
  }
  return interceptFetch(global.fetch)
}

export function wrapRequestHandler<T, TRequest extends Request>(
  handler: (req: TRequest, fn: () => T) => T
): (req: TRequest, fn: () => T) => T {
  return (req, fn) => withRequestContext(req, reader, () => handler(req, fn))
}
