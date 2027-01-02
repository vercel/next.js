import {
  NEXT_HTML_REQUEST_ID_HEADER,
  NEXT_REQUEST_ID_HEADER,
} from '../client/components/app-router-headers'
import { REQUEST_INSIGHTS_DEV_ENDPOINT } from '../shared/lib/constants'
import { formatDuration } from '../shared/lib/format-duration'
import type { RequestInsight } from '../shared/lib/request-insights'
import { isRequestInsightsSnapshot } from './next-request-insights'

type PageFetch = {
  method: string
  /** As Request Insights records it, with the values of the query redacted. */
  url: string
  /** From the start of the request for the page. */
  startMs: number
  durationMs: number
  /** Absent when it got no response. */
  status?: number
  /**
   * Whether a second request for the page made it again. `false` can be caching
   * or a page that did not ask for it. Absent when there was no second request.
   */
  again?: boolean
  /** Set when Next.js recorded that one of the requests read it from the cache. */
  cached?: true
  /** The last fetch that had answered when this one started. */
  after?: string
}

export type PageRequests = {
  /** For `next experimental-request-insights get`. */
  requestId: string
  /** What the page fetched while it rendered on the server, in order. */
  fetches: PageFetch[]
}

/** Sent with a request so that Request Insights records it under this ID. */
export const requestIdHeaders = (requestId: string) => ({
  [NEXT_REQUEST_ID_HEADER]: requestId,
  [NEXT_HTML_REQUEST_ID_HEADER]: requestId,
})

/**
 * What the dev server recorded, by the ID that was sent with each request.
 * `undefined` when it does not record requests (`experimental.requestInsights`).
 */
export async function readRequests(
  devServerUrl: URL
): Promise<Map<string, RequestInsight> | undefined> {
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
  // The latest one of an ID: a redirect to the path with or without a trailing
  // slash has the same ID as the response that follows it.
  return new Map(
    data.requests
      .filter(({ kind }) => kind === 'request')
      .map((request) => [request.htmlRequestId, request])
  )
}

const CACHED = 'hit'
const keyOf = ({ method = 'GET', url = '' }: RequestInsight['fetches'][0]) =>
  `${method} ${url}`

export function describePageRequests(
  first: RequestInsight,
  second: RequestInsight | undefined
): PageRequests {
  const repeated = (second?.fetches ?? [])
    .filter(({ cacheStatus }) => cacheStatus !== CACHED)
    .map(keyOf)
  const hits = new Set(
    [...first.fetches, ...(second?.fetches ?? [])]
      .filter(({ cacheStatus }) => cacheStatus === CACHED)
      .map(keyOf)
  )
  const made = [...first.fetches].sort(
    (a, b) => (a.startTime ?? 0) - (b.startTime ?? 0)
  )
  return {
    requestId: first.requestId,
    fetches: made.map((each, index) => {
      const start = each.startTime ?? first.startTime
      // The last one to answer before this one started.
      const before = made
        .slice(0, index)
        .filter(({ startTime = 0, durationMs = 0 }) => {
          return startTime + durationMs <= start
        })
        .sort(
          (a, b) =>
            (b.startTime ?? 0) +
            (b.durationMs ?? 0) -
            (a.startTime ?? 0) -
            (a.durationMs ?? 0)
        )[0]
      const at = repeated.indexOf(keyOf(each))
      if (at !== -1) repeated.splice(at, 1)
      return {
        method: each.method ?? 'GET',
        url: each.url ?? '',
        startMs: Math.round(start - first.startTime),
        durationMs: Math.round(each.durationMs ?? 0),
        ...(each.statusCode && { status: each.statusCode }),
        ...(second && { again: at !== -1 }),
        ...(hits.has(keyOf(each)) && { cached: true as const }),
        ...(before && { after: keyOf(before) }),
      }
    }),
  }
}

const FETCH_LINES = 8

export function printableRequests({ fetches }: PageRequests): {
  summary: string
  lines: string[]
} {
  if (fetches.length === 0) {
    return {
      summary:
        'No `fetch` call was recorded while the page rendered. Reads that do not use `fetch`, such as those of a database client, are not recorded.',
      lines: [],
    }
  }
  const again = fetches.filter((each) => each.again).length
  const took =
    Math.max(...fetches.map((each) => each.startMs + each.durationMs)) -
    Math.min(...fetches.map((each) => each.startMs))
  return {
    summary:
      `${fetches.length} ${fetches.length === 1 ? 'fetch' : 'fetches'} while it rendered, ${formatDuration(took)}` +
      (fetches.some((each) => each.again !== undefined)
        ? `. A second visit ${again === 0 ? 'makes none of them again' : again === fetches.length ? `makes ${again === 1 ? 'it' : 'them all'} again` : `makes ${again} of them again`}`
        : '') +
      '.',
    lines: [
      ...fetches
        .slice(0, FETCH_LINES)
        .map(
          (
            { method, url, durationMs, status, again: repeats, cached, after },
            index
          ) =>
            [
              `${formatDuration(durationMs)}  ${method} ${url}`,
              status !== undefined && status >= 400 && `answered ${status}`,
              // Only when they differ: the summary has said it otherwise.
              again > 0 &&
                again < fetches.length &&
                (repeats
                  ? 'made again on the second visit'
                  : !cached && 'not made on the second visit'),
              cached && 'read from the cache',
              after !== undefined &&
                `started after ${index > 0 && after === `${fetches[index - 1].method} ${fetches[index - 1].url}` ? 'the one above' : after} answered`,
            ]
              .filter(Boolean)
              .join(', ')
        ),
      ...(fetches.length > FETCH_LINES
        ? [`… ${fetches.length - FETCH_LINES} more`]
        : []),
    ],
  }
}
