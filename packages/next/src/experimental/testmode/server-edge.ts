import { withRequest as withRequestContext } from './context'
import { interceptFetch, reader } from './fetch'

const interceptedSymbol = Symbol.for('next.testmode.intercepted')

export function interceptTestApis(): () => void {
  // A Node.js proxy runs in the same global scope as the server, which has
  // already intercepted `fetch` in `server.ts`. Wrapping it again would put the
  // proxy bundle's interceptor, which has no test context during a render, in
  // front of the patched fetch, and the request it forwards loses its `init`
  // options (for example a `signal` that opts out of request memoization).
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
