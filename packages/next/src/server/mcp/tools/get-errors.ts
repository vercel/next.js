/**
 * MCP tool for retrieving error state from Next.js dev server.
 *
 * This tool provides comprehensive error reporting including:
 * - Next.js global errors (e.g., next.config validation errors)
 * - Build errors from webpack/turbopack compilation of the routes compiled so far
 * - Recent server runtime errors (rendering, route handlers, middleware, ...)
 * - Browser runtime errors with source-mapped stack traces
 *
 * Everything except the browser errors is known to the dev server and is
 * returned even when no browser is connected. `browserConnected` tells the
 * caller whether browser errors could be collected.
 *
 * For browser errors, it leverages the HMR infrastructure for server-to-browser communication.
 *
 * Flow:
 *   MCP client → server generates request ID → HMR message to browser →
 *   browser queries error overlay state → HMR response back → server performs source mapping →
 *   combined with global errors → formatted output.
 */
import { inspect } from 'util'
import z from 'next/dist/compiled/zod'
import isError from '../../../lib/is-error'
import type { McpServer } from 'next/dist/compiled/@modelcontextprotocol/sdk/server/mcp'
import type { OverlayState } from '../../../next-devtools/dev-overlay/shared'
import {
  HMR_MESSAGE_SENT_TO_BROWSER,
  type HmrMessageSentToBrowser,
} from '../../dev/hot-reloader-types'
import { formatErrors, type FormattedErrorsOutput } from './utils/format-errors'
import {
  createBrowserRequest,
  handleBrowserPageResponse,
  BEST_EFFORT_BROWSER_REQUEST_TIMEOUT_MS,
  BEST_EFFORT_BROWSER_REQUEST_SETTLE_MS,
} from './utils/browser-communication'
import {
  NextInstanceErrorState,
  getServerRuntimeErrors,
  getDevValidationStatus,
  getCookieReads,
  type DevValidationStatus,
} from './next-instance-error-state'
import { mcpTelemetryTracker } from '../mcp-telemetry-tracker'

const NO_BROWSER_CONNECTED_ERROR =
  'No browser sessions connected. Open the app in a browser to include errors from its dev overlay.'

interface FormattedBuildError {
  message: string
}

interface FormattedServerError {
  name: string
  message: string
  stack: string | null
  timestamp: string
  route: string | null
  requestId?: string
}

interface GetErrorsOutput extends FormattedErrorsOutput {
  browserConnected: boolean
  note?: string
  // Kept for backwards compatibility: set when no browser is connected.
  error?: string
  buildErrors: FormattedBuildError[]
  serverErrors: FormattedServerError[]
  validation?: Record<string, DevValidationStatus>
  /** When each route last called `cookies()`, in milliseconds since the epoch. */
  cookieReads?: Record<string, number>
  /**
   * The connected pages whose document has finished loading, as path, search
   * and hash. Absent when no page reported it.
   */
  loadedPages?: string[]
}

type PageErrorState = { errorState: OverlayState | null; loaded?: boolean }

async function getBuildErrors(
  getCompilationErrors: () => Promise<unknown[]>
): Promise<FormattedBuildError[]> {
  const errors = await getCompilationErrors()
  const seen = new Set<string>()
  const result: FormattedBuildError[] = []
  for (const error of errors) {
    const message = error instanceof Error ? error.message : formatValue(error)
    // The same issue can be reported for several entries (e.g. client and
    // server compilation of one page).
    if (seen.has(message)) continue
    seen.add(message)
    result.push({ message })
  }
  return result
}

// Unlike `String(value)`, this never throws (e.g. for `Object.create(null)`)
// and shows the contents of plain objects instead of "[object Object]".
function formatValue(value: unknown): string {
  if (typeof value === 'string') return value
  try {
    return inspect(value, { colors: false })
  } catch {
    // e.g. a custom inspect function that throws
    return `[unformattable ${value === null ? 'null' : typeof value}]`
  }
}

function getServerErrors(): FormattedServerError[] {
  return getServerRuntimeErrors().map(
    ({ error, timestamp, route, formattedStack, requestId }) => {
      // `isError` also matches errors created in another realm (e.g. the edge
      // runtime sandbox), which fail an `instanceof Error` check.
      if (isError(error)) {
        let stack: string | null = formattedStack
        if (stack === null) {
          try {
            // `inspect` applies the dev server's source mapping and ignore-listing
            // of framework frames, like the terminal output.
            stack = inspect(error, { colors: false })
          } catch {
            stack = error.stack || null
          }
        }
        return {
          name: error.name,
          message: error.message,
          stack,
          timestamp: new Date(timestamp).toISOString(),
          route,
          requestId,
        }
      }
      return {
        name: 'Error',
        message: formatValue(error),
        stack: null,
        timestamp: new Date(timestamp).toISOString(),
        route,
        requestId,
      }
    }
  )
}

export function registerGetErrorsTool(
  server: McpServer,
  sendHmrMessage: (message: HmrMessageSentToBrowser) => void,
  getActiveConnectionCount: () => number,
  getCompilationErrors: () => Promise<unknown[]>
) {
  server.registerTool(
    'get_errors',
    {
      description:
        'Get build errors of compiled routes, up to 20 server errors since the last code change (including Cache Components validation errors) with the route they came from, and warnings from loading next.config. Includes dev overlay errors for pages open in a browser.',
      inputSchema: {
        scope: z.enum(['server', 'validation']).optional(),
        validationRequestIds: z
          .array(z.string().regex(/^[0-9a-f]{1,8}$/))
          .optional(),
      },
    },
    async ({ validationRequestIds, scope }) => {
      // Track telemetry
      mcpTelemetryTracker.recordToolCall('mcp/get_errors')

      try {
        const readValidation = () =>
          Object.fromEntries(
            (validationRequestIds ?? []).flatMap((id) => {
              const status = getDevValidationStatus(id)
              return status === undefined ? [] : [[id, status] as const]
            })
          )
        if (scope === 'validation') {
          return {
            content: [
              {
                type: 'text',
                text: JSON.stringify({ validation: readValidation() }),
              },
            ],
          }
        }
        const browserConnected = getActiveConnectionCount() > 0
        const notes: string[] = []
        const [buildErrors, pages] = await Promise.all([
          getBuildErrors(getCompilationErrors).catch((error: unknown) => {
            // Still report the other errors.
            notes.push(
              `Could not collect build errors: ${
                error instanceof Error ? error.message : formatValue(error)
              }`
            )
            return []
          }),
          browserConnected && scope !== 'server'
            ? getRoutesErrorState(
                sendHmrMessage,
                getActiveConnectionCount,
                notes
              ).catch((error: unknown) => {
                // Still report the errors known to the server.
                notes.push(
                  `Could not collect errors from the connected browser sessions: ${
                    error instanceof Error ? error.message : formatValue(error)
                  } Errors from their dev overlay are not included.`
                )
                return NO_PAGES
              })
            : NO_PAGES,
        ])
        const { routesErrorState, loadedPages } = pages

        const { configErrors, sessionErrors } = await formatErrors(
          routesErrorState,
          NextInstanceErrorState
        )

        const output: GetErrorsOutput = {
          browserConnected,
          ...(notes.length > 0 ? { note: notes.join(' ') } : {}),
          ...(browserConnected || scope
            ? {}
            : { error: NO_BROWSER_CONNECTED_ERROR }),
          configErrors,
          buildErrors,
          serverErrors: getServerErrors(),
          sessionErrors,
          ...(loadedPages && { loadedPages }),
          ...(validationRequestIds && {
            validation: readValidation(),
            cookieReads: getCookieReads(),
          }),
        }

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(output),
            },
          ],
        }
      } catch (error) {
        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify({
                error: error instanceof Error ? error.message : String(error),
              }),
            },
          ],
        }
      }
    }
  )
}

async function getRoutesErrorState(
  sendHmrMessage: (message: HmrMessageSentToBrowser) => void,
  getActiveConnectionCount: () => number,
  notes: string[]
): Promise<{
  routesErrorState: Map<string, OverlayState>
  loadedPages?: string[]
}> {
  const { responses, expectedCount } =
    await createBrowserRequest<PageErrorState>(
      HMR_MESSAGE_SENT_TO_BROWSER.REQUEST_CURRENT_ERROR_STATE,
      sendHmrMessage,
      getActiveConnectionCount,
      BEST_EFFORT_BROWSER_REQUEST_TIMEOUT_MS,
      BEST_EFFORT_BROWSER_REQUEST_SETTLE_MS
    )

  if (responses.length < expectedCount) {
    notes.push(
      `${responses.length} of ${expectedCount} browser sessions responded. Dev overlay errors are included only for the sessions that responded.`
    )
  }

  // The error state for each route
  // key is the route path, value is the error state
  const routesErrorState = new Map<string, OverlayState>()
  let loadedPages: string[] | undefined
  for (const response of responses) {
    const { errorState, loaded } = response.data
    if (errorState) {
      routesErrorState.set(response.url, errorState)
    }
    // A page of an older client does not say.
    if (loaded !== undefined) {
      loadedPages ??= []
      if (loaded) loadedPages.push(displayUrl(response.url))
    }
  }
  return { routesErrorState, loadedPages }
}

const NO_PAGES: Awaited<ReturnType<typeof getRoutesErrorState>> = {
  routesErrorState: new Map(),
}

/** The same form as a session error's `url`. */
function displayUrl(url: string): string {
  try {
    const { pathname, search, hash } = new URL(url)
    return pathname + search + hash
  } catch {
    return url
  }
}

// Browser will first receive an HMR message from server to send back its error state.
// The actual state is sent back in a subsequent HMR message, which is handled by this function
// on the server.
export function handleErrorStateResponse(
  requestId: string,
  errorState: OverlayState | null,
  url: string | undefined,
  loaded?: boolean
) {
  handleBrowserPageResponse<PageErrorState>(
    requestId,
    { errorState, loaded },
    url || ''
  )
}
