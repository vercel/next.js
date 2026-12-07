import path from 'path'
import { Telemetry } from '../telemetry/storage'
import { eventRequestInsightsUsed } from '../telemetry/events/request-insights'
import { readLockfileContent, parseDevServerInfo } from '../build/lockfile'
import { getProjectDir } from '../lib/get-project-dir'
import { formatDuration } from '../shared/lib/format-duration'
import {
  getRequestInsightKind,
  isRequestInsightFor,
  type RequestInsight,
  type RequestInsightFetch,
  type RequestInsightKind,
  type RequestInsightsSnapshot,
} from '../shared/lib/request-insights'
import {
  summarizeRequestInsight,
  type RequestInsightSummary,
} from '../shared/lib/request-insights-summary'
import { loadDistDirForDevServer } from '../server/config'
import { printAndExit } from '../server/lib/utils'
import { REQUEST_INSIGHTS_DEV_ENDPOINT } from '../shared/lib/constants'

const DEFAULT_FETCH_LIMIT = 5
const DEV_SERVER_DISCOVERY_TIMEOUT_MS = 1000
const DEV_SERVER_DISCOVERY_RETRY_MS = 50

type DevServerOptions = {
  url?: string
}

export type ListRequestInsightsOptions = DevServerOptions & {
  json?: boolean
  route?: string
  sort: 'newest' | 'start'
  limit: number
}

export type GetRequestInsightOptions = DevServerOptions & {
  json?: boolean
  kind?: RequestInsightKind
}

export async function listRequestInsights(
  options: ListRequestInsightsOptions,
  directory?: string,
  rawJson = false
) {
  const snapshot = await loadSnapshot(options, directory, 'cli-list')
  if (rawJson && options.json) {
    console.log(JSON.stringify(snapshot, null, 2))
    return
  }
  const { route } = options
  const requests = route
    ? snapshot.requests.filter((request) => matchesRoute(request, route))
    : snapshot.requests
  const byStart = options.sort === 'start'
  // Both orders keep the most recent requests; `start` lays them out in
  // timeline order so overlapping work reads top to bottom.
  const recentRequests = requests.slice(-options.limit)
  const visibleRequests = byStart
    ? recentRequests.sort((first, second) => first.startTime - second.startTime)
    : recentRequests.reverse()

  if (options.json) {
    console.log(
      JSON.stringify(
        { requests: visibleRequests.map(summarizeListRequest) },
        null,
        2
      )
    )
    return
  }

  if (requests.length === 0) {
    console.log(
      route
        ? `No retained requests match "${route}".`
        : 'No request insights captured yet.'
    )
    return
  }

  console.log(
    `Showing ${visibleRequests.length} of ${requests.length} ${route ? 'matching' : 'retained'} requests (${byStart ? 'most recent, by start time' : 'newest first'}).`
  )
  const firstStart = Math.min(
    ...snapshot.requests.map((request) => request.startTime)
  )
  const displayIds = getUniqueDisplayIds(snapshot.requests)
  for (const request of visibleRequests) {
    printRequestSummary(
      request,
      displayIds.get(request) ?? request.requestId,
      byStart ? firstStart : undefined
    )
  }
}

export async function getRequestInsight(
  requestId: string,
  options: GetRequestInsightOptions,
  directory?: string
) {
  const snapshot = await loadSnapshot(options, directory, 'cli-get')
  const request = findRequest(snapshot.requests, requestId, options.kind)

  if (options.json) {
    console.log(JSON.stringify({ request }, null, 2))
  } else {
    printRequestDetails(request, snapshot.requests)
  }
}

async function loadSnapshot(
  options: DevServerOptions,
  directory: string | undefined,
  source: 'cli-list' | 'cli-get'
): Promise<RequestInsightsSnapshot> {
  const target = options.url
    ? { url: parseDevServerUrl(options.url), telemetryProject: undefined }
    : await discoverDevServer(directory)
  const endpoint = new URL(REQUEST_INSIGHTS_DEV_ENDPOINT, target.url)

  const response = await fetch(endpoint).catch((error) =>
    printAndExit(
      `Failed to reach ${endpoint.toString()}: ${error instanceof Error ? error.message : String(error)}`
    )
  )

  const text = await response.text()
  let data: unknown
  try {
    data = JSON.parse(text)
  } catch {
    printAndExit(`Invalid response from ${endpoint.toString()}: ${text}`)
  }

  if (!response.ok) {
    printAndExit(getResponseError(data, response.status))
  }

  if (!isRequestInsightsSnapshot(data)) {
    return printAndExit(
      `Invalid response from ${endpoint.toString()}: expected requests and fetches to be arrays.`
    )
  }

  // An explicit URL gives us no way to verify the server's telemetry settings.
  if (target.telemetryProject) {
    const { projectDir, distDir } = target.telemetryProject
    try {
      new Telemetry({ projectDir, distDir, skipNotify: true }).flushDetached({
        mode: 'dev',
        events: [
          eventRequestInsightsUsed(
            source,
            process.env.NEXT_TELEMETRY_SKILL?.slice(0, 64)
          ),
        ],
      })
    } catch {
      // Telemetry failures must not prevent Request Insights output.
    }
  }

  return data
}

type RequestInsightListEntry = Pick<
  RequestInsightSummary,
  | 'requestId'
  | 'source'
  | 'route'
  | 'url'
  | 'startTime'
  | 'durationMs'
  | 'status'
  | 'statusCode'
  | 'isRsc'
  | 'spanCount'
  | 'fetchCount'
  | 'cacheStatuses'
  | 'hasError'
> & { kind: RequestInsightKind }

function summarizeListRequest(
  request: RequestInsight
): RequestInsightListEntry {
  const summary = summarizeRequestInsight(request)
  // Keep list JSON small; get --json returns the full request.
  return {
    requestId: summary.requestId,
    kind: getRequestInsightKind(summary),
    source: summary.source,
    route: summary.route,
    url: summary.url,
    startTime: summary.startTime,
    durationMs: summary.durationMs,
    status: summary.status,
    statusCode: summary.statusCode,
    isRsc: summary.isRsc,
    spanCount: summary.spanCount,
    fetchCount: summary.fetchCount,
    cacheStatuses: summary.cacheStatuses,
    hasError: summary.hasError,
  }
}

function printRequestSummary(
  request: RequestInsight,
  displayId: string,
  timelineOrigin: number | undefined
): void {
  const route = getDisplayRoute(request)
  const kind = getRequestInsightKind(request)
  console.log(
    `${kind === 'instant-insights' ? `Instant Insights · ${route}` : route} ${formatDuration(request.durationMs)} ${request.status}`
  )
  console.log(
    `  kind ${kind} id ${displayId} page ${shortId(request.htmlRequestId)}`
  )
  if (timelineOrigin !== undefined) {
    const start = request.startTime - timelineOrigin
    const end =
      request.durationMs === undefined
        ? 'pending'
        : `+${formatDuration(start + request.durationMs)}`
    console.log(`  timeline +${formatDuration(start)} to ${end}`)
  }

  const visibleFetches = request.fetches.slice(0, DEFAULT_FETCH_LIMIT)
  if (visibleFetches.length < request.fetches.length) {
    console.log(
      `  showing first ${visibleFetches.length} of ${request.fetches.length} fetches`
    )
  }
  for (const fetch of visibleFetches) {
    console.log(`  fetch ${formatFetch(fetch)}`)
  }
}

function printRequestDetails(
  request: RequestInsight,
  retainedRequests: RequestInsight[]
): void {
  console.log(
    `${getDisplayRoute(request)} ${formatDuration(request.durationMs)} ${request.status}`
  )
  console.log(`  request ${request.requestId}`)
  console.log(`  page ${request.htmlRequestId}`)

  const overlaps = getOverlappingRequests(request, retainedRequests)
  if (overlaps.length > 0) {
    console.log('  Overlapping requests:')
    for (const overlap of overlaps) {
      console.log(
        `    ${formatDuration(overlap.durationMs)} ${getRequestInsightKind(overlap.request)} ${overlap.request.requestId} ${overlap.request.route ?? overlap.request.url ?? '-'}`
      )
    }
  }

  if (request.spans.length === 0) {
    console.log('  No spans recorded.')
  } else {
    console.log('  Spans (relative to request start):')
    for (const span of [...request.spans].sort(
      (first, second) => first.startTime - second.startTime
    )) {
      console.log(
        `    +${formatOffset(request, span.startTime)} ${formatDuration(span.durationMs)} ${span.name}`
      )
      console.log(
        `      span ${span.spanId ?? '-'} parent ${span.parentSpanId ?? '-'}`
      )
    }
  }

  if (request.fetches.length > 0) {
    console.log('  Fetches (relative to request start):')
    for (const fetch of request.fetches) {
      console.log(
        `    +${formatOffset(request, fetch.startTime)} ${formatFetch(fetch)}`
      )
    }
  }

  const shellWait = request.spans.find(
    (span) =>
      span.attributes?.['next.span_type'] === 'AppRender.waitShellReady' ||
      span.name === 'AppRender.waitShellReady'
  )
  if (
    typeof shellWait?.durationMs === 'number' &&
    shellWait.durationMs >= 100 &&
    shellWait.durationMs >= (request.durationMs ?? 0) / 2
  ) {
    console.log(
      '  Shell readiness dominates this request. Component-level timing is not currently captured.'
    )
  }
}

function formatFetch(fetch: RequestInsightFetch): string {
  const cacheReason = fetch.cacheReason ? ` (${fetch.cacheReason})` : ''
  return `${formatDuration(fetch.durationMs)} ${fetch.statusCode ?? '-'} ${fetch.cacheStatus ?? 'unknown'}${cacheReason} ${fetch.method ?? 'GET'} ${fetch.url ?? ''}`
}

function formatOffset(
  request: RequestInsight,
  startTime: number | undefined
): string {
  return startTime === undefined
    ? '-'
    : formatDuration(Math.max(0, startTime - request.startTime))
}

function getDisplayRoute(request: RequestInsight): string {
  return request.route ?? request.url ?? request.requestId
}

function matchesRoute(request: RequestInsight, route: string): boolean {
  if (request.route === route) return true
  if (!request.url) return false

  try {
    return new URL(request.url, 'http://next.local').pathname === route
  } catch {
    return false
  }
}

function findRequest(
  requests: RequestInsight[],
  id: string,
  kind?: RequestInsightKind
): RequestInsight {
  const candidates = kind
    ? requests.filter((request) => getRequestInsightKind(request) === kind)
    : requests
  const requestId = resolveRequestId(
    candidates.map((request) => request.requestId),
    id
  )
  const related = candidates.filter((request) =>
    isRequestInsightFor(request, requestId)
  )
  // `get` shows one entry; the request wins over its Instant Insights entry
  // unless --kind asks for the latter.
  return (
    related.find((request) => getRequestInsightKind(request) === 'request') ??
    related[0]
  )
}

function resolveRequestId(requestIds: string[], id: string): string {
  if (requestIds.includes(id)) return id
  const matches = new Set(
    requestIds.filter((requestId) => requestId.startsWith(id))
  )
  if (matches.size === 0) {
    return printAndExit(`No retained request matches "${id}".`)
  }
  if (matches.size > 1) {
    return printAndExit(
      `Request ID prefix "${id}" is ambiguous (${matches.size} matches).`
    )
  }
  return [...matches][0]
}

async function discoverDevServer(directory?: string) {
  const projectDir = getProjectDir(directory)
  // This command doesn't know which bundler the dev server uses.
  const { distDir: configDistDir } = await loadDistDirForDevServer(projectDir)
  const distDir = path.join(projectDir, configDistDir)
  const lockfilePath = path.join(distDir, 'lock')
  const deadline = Date.now() + DEV_SERVER_DISCOVERY_TIMEOUT_MS

  while (Date.now() < deadline) {
    const server = readLiveDevServerInfo(lockfilePath)
    if (server) {
      return {
        url: parseDevServerUrl(server.appUrl),
        telemetryProject:
          server.telemetryDisabled === false
            ? { projectDir, distDir }
            : undefined,
      }
    }

    await new Promise((resolve) =>
      setTimeout(resolve, DEV_SERVER_DISCOVERY_RETRY_MS)
    )
  }

  return printAndExit(
    `Unable to discover a running Next.js dev server from ${lockfilePath}. Start next dev or pass --url.`
  )
}

function readLiveDevServerInfo(lockfilePath: string) {
  const lockfileContent = readLockfileContent(lockfilePath)
  const serverInfo = lockfileContent
    ? parseDevServerInfo(lockfileContent)
    : undefined
  // A crashed server can leave a readable file after the OS releases its lock.
  return serverInfo &&
    typeof serverInfo.appUrl === 'string' &&
    isProcessAlive(serverInfo.pid)
    ? serverInfo
    : undefined
}

function isProcessAlive(pid: unknown): boolean {
  if (typeof pid !== 'number') return true
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM'
  }
}

function getResponseError(data: unknown, status: number): string {
  if (
    typeof data === 'object' &&
    data !== null &&
    'error' in data &&
    typeof data.error === 'string'
  ) {
    return data.error
  }

  return `Request failed with ${status}`
}

function isRequestInsightsSnapshot(
  data: unknown
): data is RequestInsightsSnapshot {
  return (
    typeof data === 'object' &&
    data !== null &&
    'requests' in data &&
    Array.isArray(data.requests) &&
    data.requests.every(isRequestInsight)
  )
}

function isRequestInsight(request: unknown): request is RequestInsight {
  return (
    typeof request === 'object' &&
    request !== null &&
    'fetches' in request &&
    Array.isArray(request.fetches)
  )
}

function parseDevServerUrl(value: string): URL {
  let url: URL

  try {
    url = new URL(value)
  } catch {
    return printAndExit(
      `Invalid dev server URL "${value}". Pass a valid HTTP or HTTPS URL.`
    )
  }

  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return printAndExit(
      `Invalid dev server URL "${value}". Pass a valid HTTP or HTTPS URL.`
    )
  }

  return url
}

function shortId(id: string | undefined): string {
  if (!id) {
    return '-'
  }

  return id.length > 8 ? id.slice(0, 8) : id
}

function getUniqueDisplayIds(
  requests: RequestInsight[]
): Map<RequestInsight, string> {
  const result = new Map<RequestInsight, string>()
  for (const request of requests) {
    let length = Math.min(8, request.requestId.length)
    while (
      length < request.requestId.length &&
      !isUniqueRequestPrefix(requests, request, length)
    ) {
      length++
    }
    result.set(request, request.requestId.slice(0, length))
  }
  return result
}

function isUniqueRequestPrefix(
  requests: RequestInsight[],
  request: RequestInsight,
  length: number
): boolean {
  const prefix = request.requestId.slice(0, length)
  return !requests.some(
    (candidate) =>
      candidate !== request && candidate.requestId.startsWith(prefix)
  )
}

function getOverlappingRequests(
  request: RequestInsight,
  requests: RequestInsight[]
): Array<{ request: RequestInsight; durationMs: number }> {
  const now = Date.now()
  const requestEnd =
    request.status === 'pending'
      ? now
      : request.startTime + (request.durationMs ?? 0)
  return requests
    .filter((candidate) => candidate.requestId !== request.requestId)
    .map((candidate) => {
      const candidateEnd =
        candidate.status === 'pending'
          ? now
          : candidate.startTime + (candidate.durationMs ?? 0)
      return {
        request: candidate,
        durationMs:
          Math.min(requestEnd, candidateEnd) -
          Math.max(request.startTime, candidate.startTime),
      }
    })
    .filter((overlap) => overlap.durationMs > 0)
    .sort((first, second) => second.durationMs - first.durationMs)
}
