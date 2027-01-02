import { getValidatedDevRequestId } from '../../lib/dev-request-id'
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
 * keeps only the most recent `MAX_SERVER_RUNTIME_ERRORS` entries since the
 * last code change or dev server restart.
 */
export interface ServerRuntimeErrorEntry {
  error: unknown
  timestamp: number
  /**
   * The App Router route that was rendering when the error was recorded, such
   * as `/blog/[slug]`. Unknown for errors outside of a render.
   */
  route: string | null
  /**
   * The stack as already formatted by `util.inspect` (source-mapped, with the
   * code frame), e.g. by the dev validation worker. Inspecting the error again
   * would rebuild the stack from its frames and drop the code frame.
   */
  formattedStack: string | null
  requestId?: string
}

export const MAX_SERVER_RUNTIME_ERRORS = 20

export const NextInstanceErrorState: {
  nextConfig: unknown[]
  nextConfigWarnings: Set<string>
} = {
  nextConfig: [],
  nextConfigWarnings: new Set(),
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

export function clearServerRuntimeErrors(): void {
  getServerRuntimeErrors().length = 0
}

export function recordServerRuntimeError(
  error: unknown,
  route: string | null = null,
  formattedStack: string | null = null,
  requestId?: string
): void {
  const entries = getServerRuntimeErrors()
  while (entries.length >= MAX_SERVER_RUNTIME_ERRORS) {
    entries.shift()
  }
  entries.push({
    error,
    timestamp: Date.now(),
    route,
    formattedStack,
    // The ID comes from a request header. Only the form the dev client sends
    // is kept, so that no other text from a request is stored here and
    // returned to whoever reads the errors.
    requestId: getValidatedDevRequestId(requestId),
  })
}

export type DevValidationStatus = 'pending' | 'passed' | 'skipped' | 'failed'

const MAX_DEV_VALIDATIONS = 256
const DEV_VALIDATIONS_KEY = Symbol.for('next.mcp.devValidations')
const validationGlobal = globalThis as typeof globalThis & {
  [DEV_VALIDATIONS_KEY]?: Map<string, DevValidationStatus>
}

export function recordDevValidationStatus(
  requestId: string,
  status: DevValidationStatus
): void {
  const entries = (validationGlobal[DEV_VALIDATIONS_KEY] ??= new Map())
  entries.delete(requestId)
  entries.set(requestId, status)
  if (entries.size > MAX_DEV_VALIDATIONS) {
    const oldest = entries.keys().next()
    if (!oldest.done) entries.delete(oldest.value)
  }
}

export function getDevValidationStatus(
  requestId: string
): DevValidationStatus | undefined {
  return validationGlobal[DEV_VALIDATIONS_KEY]?.get(requestId)
}

const COOKIE_READS_KEY = Symbol.for('next.mcp.cookieReads')
const cookieReadsGlobal = globalThis as typeof globalThis & {
  [COOKIE_READS_KEY]?: Map<string, number>
}

export function recordCookieRead(route: string): void {
  ;(cookieReadsGlobal[COOKIE_READS_KEY] ??= new Map()).set(route, Date.now())
}

/** When each route last called `cookies()`. */
export function getCookieReads(): Record<string, number> {
  return Object.fromEntries(cookieReadsGlobal[COOKIE_READS_KEY] ?? [])
}
