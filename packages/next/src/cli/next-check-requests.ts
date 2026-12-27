import {
  NEXT_HTML_REQUEST_ID_HEADER,
  NEXT_REQUEST_ID_HEADER,
} from '../client/components/app-router-headers'
import { REQUEST_INSIGHTS_DEV_ENDPOINT } from '../shared/lib/constants'
import { formatDuration } from '../shared/lib/format-duration'
import {
  SLOW_REQUEST_MS,
  SLOW_WORK_MS,
  getCompileAttribution,
  getUniqueDisplayIds,
  isRequestInsightsSnapshot,
} from './next-request-insights'

export type SlowRequest = {
  /** For `next experimental-request-insights get`. */
  requestId: string
  durationMs: number
  /** The part of it that was compiling, which a second request does not have. */
  compileMs?: number
  /** The slowest fetches made while it rendered, slowest first. */
  fetches: { method?: string; url: string; durationMs: number }[]
}

/** Sent with a request so that Request Insights records it under this ID. */
export const requestIdHeaders = (requestId: string) => ({
  [NEXT_REQUEST_ID_HEADER]: requestId,
  [NEXT_HTML_REQUEST_ID_HEADER]: requestId,
})

/**
 * Finds the slow ones among the requests with these IDs. `undefined` when the
 * dev server does not record requests (`experimental.requestInsights`).
 */
export async function findSlowRequests(
  devServerUrl: URL,
  requestIds: string[]
): Promise<Map<string, SlowRequest> | undefined> {
  let data: unknown
  try {
    const response = await fetch(
      new URL(REQUEST_INSIGHTS_DEV_ENDPOINT, devServerUrl),
      { signal: AbortSignal.timeout(10_000) }
    )
    if (!response.ok) return undefined
    data = await response.json()
  } catch {
    return undefined
  }
  if (!isRequestInsightsSnapshot(data)) return undefined

  const slow = new Map<string, SlowRequest>()
  const displayIds = getUniqueDisplayIds(data.requests)
  for (const id of requestIds) {
    // The latest one: a redirect to the path with or without a trailing slash
    // has the same ID as the response that follows it.
    const request = data.requests.findLast(
      ({ kind, htmlRequestId, durationMs }) =>
        kind === 'request' && htmlRequestId === id && durationMs !== undefined
    )
    const durationMs = request?.durationMs ?? 0
    if (!request || durationMs <= SLOW_REQUEST_MS) continue
    const compile = getCompileAttribution(request)
    if (
      compile &&
      compile.slowestWorkMs <= SLOW_WORK_MS &&
      durationMs - compile.compileMs <= SLOW_REQUEST_MS
    ) {
      continue
    }
    slow.set(id, {
      requestId: displayIds.get(request) ?? request.requestId,
      durationMs: Math.round(durationMs),
      ...(compile && { compileMs: Math.round(compile.compileMs) }),
      fetches: request.fetches
        .map(({ method, url = '', durationMs: took = 0 }) => ({
          method,
          url,
          durationMs: Math.round(took),
        }))
        .filter((each) => each.durationMs > SLOW_WORK_MS)
        .sort((a, b) => b.durationMs - a.durationMs)
        .slice(0, 3),
    })
  }
  return slow
}

export function describeSlowRequest({
  durationMs,
  compileMs,
  fetches,
}: SlowRequest): { summary: string; lines: string[] } {
  return {
    summary:
      `the server took ${formatDuration(durationMs)}` +
      (compileMs ? `, ${formatDuration(compileMs)} of it compiling` : ''),
    lines: fetches.map(
      ({ method = 'GET', url, durationMs: took }) =>
        `${formatDuration(took)}  ${method} ${url}`
    ),
  }
}
