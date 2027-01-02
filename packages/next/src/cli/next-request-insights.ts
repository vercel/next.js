import path from 'path'
import { readLockfileContent, parseDevServerInfo } from '../build/lockfile'
import { getProjectDir } from '../lib/get-project-dir'
import { formatDuration } from '../shared/lib/format-duration'
import {
  findRequestInsight,
  type RequestInsight,
  type RequestInsightFetch,
  type RequestInsightsSnapshot,
  type RequestInsightWithValidations,
} from '../shared/lib/request-insights'
import { summarizeRequestInsight } from '../shared/lib/request-insights-summary'
import { resolveDevDistDir } from './resolve-dev-dist-dir'
import { printAndExit } from '../server/lib/utils'
import { REQUEST_INSIGHTS_DEV_ENDPOINT } from '../shared/lib/constants'

const DEFAULT_FETCH_LIMIT = 5
// Agent-facing threshold for slow request hints.
export const SLOW_REQUEST_MS = 1000
// Work this long is worth reporting even when a cold compile dominates.
export const SLOW_WORK_MS = 500
const DEV_SERVER_DISCOVERY_TIMEOUT_MS = 1000
const DEV_SERVER_DISCOVERY_RETRY_MS = 50

type DevServerOptions = {
  url?: string
}

export type ListRequestInsightsOptions = DevServerOptions & {
  json?: boolean
  route?: string
  longerThan?: number
  sort: 'newest' | 'start'
  limit: number
}

export type GetRequestInsightOptions = DevServerOptions & {
  json?: boolean
}

export async function listRequestInsights(
  options: ListRequestInsightsOptions,
  directory?: string,
  rawJson = false
) {
  const snapshot = await loadSnapshot(options, directory)
  if (rawJson && options.json) {
    console.log(JSON.stringify(snapshot, null, 2))
    return
  }
  const { route, longerThan } = options
  const requests = snapshot.requests.filter(
    (request) =>
      (!route || matchesRoute(request, route)) &&
      (longerThan === undefined ||
        (request.durationMs !== undefined && request.durationMs > longerThan))
  )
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
        { requests: visibleRequests.map(summarizeRequestInsight) },
        null,
        2
      )
    )
    return
  }

  if (requests.length === 0) {
    console.log(
      longerThan !== undefined
        ? `No retained requests longer than ${formatDuration(longerThan)}${route ? ` match "${route}"` : ''}.`
        : route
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
  const snapshot = await loadSnapshot(options, directory)
  const found = findRequest(snapshot.requests, requestId)

  if (options.json) {
    const { request = null, instantInsights } = found
    console.log(JSON.stringify({ request, instantInsights }, null, 2))
    return
  }
  if (found.request) {
    printRequestDetails(found.request, snapshot.requests)
  } else {
    console.log(`Request ${found.requestId} is no longer retained.`)
  }
  for (const entry of found.instantInsights) {
    console.log()
    console.log('Instant Insights validation:')
    printRequestDetails(entry, snapshot.requests)
  }
}

async function loadSnapshot(
  options: DevServerOptions,
  directory: string | undefined
): Promise<RequestInsightsSnapshot> {
  const devServerUrl = options.url
    ? parseDevServerUrl(options.url)
    : await discoverDevServerUrl(directory)
  const endpoint = new URL(REQUEST_INSIGHTS_DEV_ENDPOINT, devServerUrl)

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

  return data
}

function printRequestSummary(
  request: RequestInsight,
  displayId: string,
  timelineOrigin: number | undefined
): void {
  const route = getDisplayRoute(request)
  const kind = request.kind
  console.log(
    `${kind === 'instant-insights' ? `Instant Insights · ${route}` : route} ${formatDuration(request.durationMs)} ${request.status}`
  )
  console.log(
    `  kind ${kind} id ${displayId} page ${shortId(request.htmlRequestId)}`
  )
  if (request.parentRequestId) {
    console.log(`  parent ${request.parentRequestId}`)
  }
  if (timelineOrigin !== undefined) {
    const start = request.startTime - timelineOrigin
    const end =
      request.durationMs === undefined
        ? 'pending'
        : `+${formatDuration(start + request.durationMs)}`
    console.log(`  timeline +${formatDuration(start)} to ${end}`)
  }
  if ((request.durationMs ?? 0) > SLOW_REQUEST_MS) {
    console.log(
      `  slow: run \`npx --no-install next experimental-request-insights get ${displayId}\``
    )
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
  if (request.parentRequestId) {
    console.log(`  parent ${request.parentRequestId}`)
  }

  const overlaps = getOverlappingRequests(request, retainedRequests)
  if (overlaps.length > 0) {
    console.log('  Overlapping requests:')
    for (const overlap of overlaps) {
      console.log(
        `    ${formatDuration(overlap.durationMs)} ${overlap.request.kind} ${overlap.request.requestId} ${overlap.request.route ?? overlap.request.url ?? '-'}`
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

  printCompileAttribution(request)
}

export type CompileAttribution = {
  compileMs: number
  slowestWorkMs: number
}

export function getCompileAttribution(
  request: RequestInsight
): CompileAttribution | undefined {
  const [compile] = request.spans
    .filter(
      (span) =>
        span.attributes?.['next.span_type'] === 'compile-path' ||
        span.name === 'compile-path'
    )
    .sort((first, second) => (second.durationMs ?? 0) - (first.durationMs ?? 0))
  // An incidental compile on a request slowed by something else isn't the story.
  if (
    !compile?.durationMs ||
    compile.durationMs < (request.durationMs ?? 0) / 2
  ) {
    return undefined
  }
  const compileEnd = compile.startTime + compile.durationMs

  // Spans enclosing the compile (e.g. an OTel HTTP server span) would always win.
  const slowestWorkMs = Math.max(
    0,
    ...request.fetches.map((fetch) => fetch.durationMs ?? 0),
    ...request.spans
      .filter(
        (span) =>
          (span.category === 'application' ||
            span.category === 'opentelemetry') &&
          !(
            span.startTime <= compile.startTime &&
            span.startTime + (span.durationMs ?? 0) >= compileEnd
          )
      )
      .map((span) => span.durationMs ?? 0)
  )
  return { compileMs: compile.durationMs, slowestWorkMs }
}

function printCompileAttribution(request: RequestInsight): void {
  const attribution = getCompileAttribution(request)
  if (!attribution) return
  const compileTime = formatDuration(attribution.compileMs)
  console.log(
    attribution.slowestWorkMs > SLOW_WORK_MS
      ? `  Compilation took ${compileTime}, but a fetch or application span took ${formatDuration(attribution.slowestWorkMs)}. Investigate that work.`
      : `  Compilation took ${compileTime} and no fetch or application span exceeded ${formatDuration(SLOW_WORK_MS)}. Treat this delay as cold compilation.`
  )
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

function matchIds(ids: string[], id: string): Set<string> {
  return ids.includes(id)
    ? new Set([id])
    : new Set(ids.filter((candidate) => candidate.startsWith(id)))
}

function findRequest(
  requests: RequestInsight[],
  id: string
): RequestInsightWithValidations & { requestId: string } {
  // The page request can be evicted before its validation render; its ID
  // should still reach that render.
  const candidates = matchIds(
    requests.flatMap((request) =>
      request.parentRequestId
        ? [request.requestId, request.parentRequestId]
        : [request.requestId]
    ),
    id
  )
  if (candidates.size === 0) {
    return printAndExit(`No retained request matches "${id}".`)
  }
  if (candidates.size > 1) {
    const lines = [...candidates].map((candidate) => {
      const request = requests.find((r) => r.requestId === candidate)
      return request
        ? `  ${candidate} ${request.kind} ${request.route ?? request.url ?? '-'}`
        : `  ${candidate} (evicted)`
    })
    return printAndExit(
      `Request ID prefix "${id}" is ambiguous (${candidates.size} matches).\nCandidates:\n${lines.join('\n')}`
    )
  }

  const [requestId] = candidates
  return { requestId, ...findRequestInsight(requests, requestId) }
}

async function discoverDevServerUrl(directory?: string): Promise<URL> {
  const projectDir = getProjectDir(directory)
  const distDir = await resolveDevDistDir(projectDir).catch((error: unknown) =>
    printAndExit(error instanceof Error ? error.message : String(error))
  )
  const lockfilePath = path.join(projectDir, distDir, 'lock')
  const deadline = Date.now() + DEV_SERVER_DISCOVERY_TIMEOUT_MS

  while (Date.now() < deadline) {
    const serverUrl = readDevServerUrl(lockfilePath)
    if (serverUrl) return serverUrl

    await new Promise((resolve) =>
      setTimeout(resolve, DEV_SERVER_DISCOVERY_RETRY_MS)
    )
  }

  return printAndExit(
    `Unable to discover a running Next.js dev server from ${lockfilePath}. Start next dev or pass --url.`
  )
}

function readDevServerUrl(lockfilePath: string): URL | undefined {
  const lockfileContent = readLockfileContent(lockfilePath)
  const serverInfo = lockfileContent
    ? parseDevServerInfo(lockfileContent)
    : undefined
  // A crashed server can leave a readable file after the OS releases its lock.
  return serverInfo &&
    typeof serverInfo.appUrl === 'string' &&
    isProcessAlive(serverInfo.pid)
    ? parseDevServerUrl(serverInfo.appUrl)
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

export function isRequestInsightsSnapshot(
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
    'kind' in request &&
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

export function getUniqueDisplayIds(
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
