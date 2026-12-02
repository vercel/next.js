/**
 * MCP tool that checks one route without a browser.
 *
 * It compiles the route, requests it from the running dev server, and returns
 * the outcome of the Cache Components validation for that request: the same
 * blocking-route and instant errors that `next dev` prints to the terminal and
 * shows in the dev overlay.
 *
 * Unlike `get_errors`, this tool checks its own HTML request. The browser's
 * session cookies and cache settings do not affect that request.
 */
import { randomUUID } from 'node:crypto'
import { djb2Hash } from '../../../shared/lib/hash'
import type { OverlayState } from '../../../next-devtools/dev-overlay/shared'
import {
  HMR_MESSAGE_SENT_TO_BROWSER,
  type HmrMessageSentToBrowser,
} from '../../dev/hot-reloader-types'
import {
  createBrowserRequest,
  DEFAULT_BROWSER_REQUEST_TIMEOUT_MS,
} from './utils/browser-communication'
import { formatErrors, type FormattedErrorsOutput } from './utils/format-errors'
import { NEXT_HTML_REQUEST_ID_HEADER } from '../../../client/components/app-router-headers'
import type { McpServer } from 'next/dist/compiled/@modelcontextprotocol/sdk/server/mcp'
import { mcpTelemetryTracker } from '../mcp-telemetry-tracker'
import type { FormattedIssue } from './utils/format-compilation-issues'
import {
  onDevValidationResult,
  type DevValidationError,
  type DevValidationResult,
} from '../../app-render/dev-validation-results'
import z from 'next/dist/compiled/zod'

const VALIDATION_TIMEOUT_MS = 30_000

type Validation =
  | { status: 'validated'; errors: DevValidationError[] }
  | { status: 'not-run'; reason: string }

export function registerCheckRouteTool(
  server: McpServer,
  options: {
    getDevServerUrl: () => string | undefined
    sendHmrMessage: (message: HmrMessageSentToBrowser) => void
    getActiveConnectionCount: () => number
    cacheComponents: boolean
    compileRoute?: (opts: {
      path?: string
    }) => Promise<{ routeSpecifier: string; issues: FormattedIssue[] }>
  }
) {
  server.registerTool(
    'check_route',
    {
      description:
        'Check one route of the running dev server. No browser is required. ' +
        'Compiles the route, requests it, and waits for the Cache Components validation of that request. ' +
        'The browser field reports current error overlays from responding tabs on this exact URL. ' +
        '`validation.errors` holds the blocking-route and instant errors that `next dev` would print for the route, ' +
        'each as { message, location, stack } where `location` is the `file:line:column` in the app source, ' +
        'such as uncached or request-time data read outside <Suspense>. ' +
        'Use this after editing a route to check development validation findings. ' +
        'The fresh request does not use browser cookies. For a session-dependent issue, reproduce it in a tab, keep it on the affected URL and set requireBrowser: true. A clean overlay is an observation, not a replay of the interaction.',
      inputSchema: {
        requireBrowser: z
          .boolean()
          .optional()
          .describe(
            'Require a matching tab and complete browser responses before reporting success.'
          ),
        path: z
          .string()
          .describe(
            'A URL path on this site (e.g. "/", "/blog/hello-world?page=2"). Do not include scheme/host/port.'
          ),
      },
    },
    async ({ path, requireBrowser }) => {
      mcpTelemetryTracker.recordToolCall('mcp/check_route')

      const devServerUrl = options.getDevServerUrl()
      if (!devServerUrl) {
        return failure({ path, error: 'The dev server URL is not known yet.' })
      }
      if (!path.startsWith('/') || path.startsWith('//')) {
        return failure({
          path,
          error: 'Provide a path that starts with a single "/".',
        })
      }

      const target = new URL(path, devServerUrl)
      // URL parsing treats a backslash as a slash, so a path such as `/\\host`
      // resolves to another origin. Only ever request this dev server.
      if (target.origin !== new URL(devServerUrl).origin) {
        return failure({
          path,
          error: 'Provide a path that starts with a single "/".',
        })
      }
      const url = target.pathname + target.search

      const browserUrl = new URL(
        process.env.__NEXT_DEV_BROWSER_ORIGIN || devServerUrl
      )
      // Copy URL components individually: never reparse a pathname as an authority.
      browserUrl.pathname = target.pathname
      browserUrl.search = target.search
      const browserResult = observeBrowser(
        browserUrl,
        options.sendHmrMessage,
        options.getActiveConnectionCount
      )

      let routeSpecifier: string | undefined
      let compilationIssues: FormattedIssue[] = []
      if (options.compileRoute) {
        try {
          const compiled = await options.compileRoute({ path: url })
          routeSpecifier = compiled.routeSpecifier
          compilationIssues = compiled.issues
        } catch (error) {
          if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
            return failure({
              path,
              notFound: true,
              ok: false,
              browser: await browserResult,
            })
          }
          return failure({
            path,
            ok: false,
            browser: await browserResult,
            error: error instanceof Error ? error.message : String(error),
          })
        }
      }

      // Listen before requesting: validation can settle as soon as the
      // response is sent.
      const htmlRequestId = randomUUID()
      const signal = AbortSignal.timeout(VALIDATION_TIMEOUT_MS)
      const settled = waitForValidation(htmlRequestId, signal)

      let response: Response
      try {
        response = await fetch(target, {
          headers: {
            accept: 'text/html',
            [NEXT_HTML_REQUEST_ID_HEADER]: htmlRequestId,
          },
          signal,
          redirect: 'manual',
        })
        // Read the whole body so the render, and with it the validation
        // inputs, completes.
        await response.body?.pipeTo(new WritableStream(), { signal })
      } catch (error) {
        settled.cancel()
        if (signal.aborted) {
          return failure({
            path: url,
            routeSpecifier,
            compilationIssues,
            browser: await browserResult,
            validation: describe(undefined),
            ok: false,
          })
        }
        return failure({
          path,
          browser: await browserResult,
          error: error instanceof Error ? error.message : String(error),
        })
      }

      let validation: Validation
      const contentType = response.headers.get('content-type') ?? ''
      if (!options.cacheComponents) {
        settled.cancel()
        validation = {
          status: 'not-run',
          reason:
            'Validation needs `cacheComponents: true` in next.config. Without it routes are not prerendered into a static shell.',
        }
      } else if (response.status >= 300 && response.status < 400) {
        settled.cancel()
        validation = {
          status: 'not-run',
          reason: `The route redirected to ${response.headers.get('location') ?? 'another URL'}. Check that path instead.`,
        }
      } else if (!contentType.includes('text/html')) {
        settled.cancel()
        validation = {
          status: 'not-run',
          reason: 'The route did not render a page.',
        }
      } else {
        validation = describe(await settled.result)
      }

      const browser = await browserResult
      const ok =
        browser.sessionErrors.length === 0 &&
        (!requireBrowser || browser.status === 'observed') &&
        response.ok &&
        compilationIssues.every(
          ({ severity }) =>
            severity !== 'error' && severity !== 'fatal' && severity !== 'bug'
        ) &&
        validation.status === 'validated' &&
        validation.errors.length === 0

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              path: url,
              routeSpecifier,
              httpStatus: response.status,
              compilationIssues,
              validation,
              browser,
              ok,
            }),
          },
        ],
      }
    }
  )
}

// Read the overlay of each matching tab independently. Coalescing by URL would
// let a clean signed-out tab overwrite a finding from a signed-in one.
async function observeBrowser(
  target: URL,
  sendHmrMessage: (message: HmrMessageSentToBrowser) => void,
  getActiveConnectionCount: () => number
): Promise<{
  status: 'observed' | 'not-observed' | 'partial'
  matchingTabs: number
  sessionErrors: FormattedErrorsOutput['sessionErrors']
}> {
  const connectionCount = getActiveConnectionCount()
  try {
    const responses = await createBrowserRequest<OverlayState | null>(
      {
        type: HMR_MESSAGE_SENT_TO_BROWSER.REQUEST_CURRENT_ERROR_STATE,
        // Do not broadcast the caller’s query string to every connected tab.
        targetUrlHash: djb2Hash(target.href),
      },
      sendHmrMessage,
      connectionCount,
      DEFAULT_BROWSER_REQUEST_TIMEOUT_MS
    )
    const matching = responses.filter(({ url }) => url === target.href)
    const snapshots = matching.flatMap(({ data }) => (data ? [data] : []))
    const results = await Promise.all(
      snapshots.map((state) => formatErrors(new Map([[target.href, state]])))
    )
    const partial =
      responses.length !== connectionCount ||
      snapshots.length !== matching.length
    return {
      status: partial
        ? 'partial'
        : snapshots.length
          ? 'observed'
          : 'not-observed',
      matchingTabs: snapshots.length,
      sessionErrors: results.flatMap((result) => result.sessionErrors),
    }
  } catch {
    return { status: 'partial', matchingTabs: 0, sessionErrors: [] }
  }
}

function describe(result: DevValidationResult | undefined): Validation {
  if (!result) {
    return {
      status: 'not-run',
      reason: `No validation result arrived within ${VALIDATION_TIMEOUT_MS / 1000} seconds.`,
    }
  }
  switch (result.status) {
    case 'validated':
      return { status: 'validated', errors: result.errors }
    case 'skipped':
      return {
        status: 'not-run',
        reason:
          'Server caches were bypassed for this request, so validation was skipped. Draft Mode does this. Disable it and check again.',
      }
    case 'aborted':
      return {
        status: 'not-run',
        reason: 'The dev server superseded this validation. Check again.',
      }
    case 'failed':
      return {
        status: 'not-run',
        reason:
          'Development validation failed to finish. Check the dev server log.',
      }
    default:
      return result.status satisfies never
  }
}

function waitForValidation(
  htmlRequestId: string,
  signal: AbortSignal
): {
  result: Promise<DevValidationResult | undefined>
  cancel: () => void
} {
  let cancel!: () => void
  const result = new Promise<DevValidationResult | undefined>((resolve) => {
    const unsubscribe = onDevValidationResult(htmlRequestId, finish)
    cancel = () => finish(undefined)
    signal.addEventListener('abort', cancel, { once: true })

    function finish(value: DevValidationResult | undefined) {
      unsubscribe()
      signal.removeEventListener('abort', cancel)
      resolve(value)
    }
  })
  return { result, cancel }
}

function failure(payload: Record<string, unknown>) {
  return {
    isError: true,
    content: [{ type: 'text' as const, text: JSON.stringify(payload) }],
  }
}
