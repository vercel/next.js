/**
 * Global error state for Next.js instance-level errors that are not associated
 * with a specific browser session or route. This state is exposed through the MCP server's `get_errors`
 * tool as well. This covers the errors that are global to the Next.js instance, such as errors in next.config.js
 * and errors thrown while handling requests on the server.
 *
 *
 * ## Usage
 *
 * This state is directly manipulated by various parts of the Next.js dev server:
 *
 * // Reset the error state
 * NextInstanceErrorState.[errorType] = []
 *
 * // Capture an error for a specific error type
 * NextInstanceErrorState.[errorType].push(err)
 *
 * Server runtime errors are recorded with `recordServerRuntimeError()`, which
 * keeps only the most recent `MAX_SERVER_RUNTIME_ERRORS` entries until the
 * dev server restarts.
 */
export interface ServerRuntimeErrorEntry {
  error: unknown
  timestamp: number
}

export const MAX_SERVER_RUNTIME_ERRORS = 20

export const NextInstanceErrorState: {
  nextConfig: unknown[]
} = {
  nextConfig: [],
}

// The server runtime errors are shared via globalThis, so that every copy of
// this module in the process (e.g. one bundled into a pre-compiled server
// runtime) records into the same list.
const SERVER_RUNTIME_ERRORS_KEY = Symbol.for('next.mcp.serverRuntimeErrors')
const _global = globalThis as typeof globalThis & {
  [SERVER_RUNTIME_ERRORS_KEY]?: ServerRuntimeErrorEntry[]
}

export function getServerRuntimeErrors(): ServerRuntimeErrorEntry[] {
  return (_global[SERVER_RUNTIME_ERRORS_KEY] ??= [])
}

export function recordServerRuntimeError(error: unknown): void {
  const entries = getServerRuntimeErrors()
  entries.push({ error, timestamp: Date.now() })
  if (entries.length > MAX_SERVER_RUNTIME_ERRORS) {
    entries.splice(0, entries.length - MAX_SERVER_RUNTIME_ERRORS)
  }
}
