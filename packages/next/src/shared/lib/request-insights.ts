export type RequestInsightKind = 'request' | 'instant-insights' | 'background'

export const REQUEST_INSIGHT_REQUEST_SPAN_TYPE = 'BaseServer.handleRequest'
export const REQUEST_INSIGHT_PROXY_SPAN_TYPE = 'Middleware.execute'

export const REQUEST_INSIGHT_SOURCES = [
  'page',
  'app-route',
  'pages-api',
  'image',
  'asset',
  'proxy',
  'background',
  'unknown',
] as const

export type RequestInsightSource = (typeof REQUEST_INSIGHT_SOURCES)[number]
export type RequestInsightProxyStatus = 'matched' | 'bypassed'

type RequestInsightAttributeValue =
  | string
  | number
  | boolean
  | Array<null | undefined | string>
  | Array<null | undefined | number>
  | Array<null | undefined | boolean>

export type RequestInsightSpanCategory =
  | 'nextjs'
  | 'application'
  | 'opentelemetry'

export type RequestInsightSpan = {
  name: string
  category: RequestInsightSpanCategory
  startTime: number
  durationMs?: number
  status?: 'ok' | 'error'
  traceId?: string
  spanId?: string
  parentSpanId?: string
  attributes?: Record<string, RequestInsightAttributeValue>
  links?: Array<{
    traceId: string
    spanId: string
    attributes?: Record<string, RequestInsightAttributeValue>
  }>
  events?: Array<{
    name: string
    timestamp: number
    attributes?: Record<string, RequestInsightAttributeValue>
  }>
  error?: {
    type?: string
    message?: string
  }
}

export type RequestInsightFetch = {
  url?: string
  method?: string
  statusCode?: number
  startTime?: number
  durationMs?: number
  cacheStatus?: string
  cacheReason?: string
  index?: number
}

// Instant Insights validates another request, so it must name that request.
// It has no source of its own: it is a render, not an incoming request.
export type RequestInsightRelation =
  | {
      kind: Exclude<RequestInsightKind, 'instant-insights'>
      parentRequestId?: undefined
      source: RequestInsightSource
    }
  | {
      kind: 'instant-insights'
      parentRequestId: string
      source?: undefined
    }

export type RequestInsight = RequestInsightRelation & {
  requestId: string
  proxyStatus?: RequestInsightProxyStatus
  htmlRequestId: string
  route?: string
  url?: string
  startTime: number
  durationMs?: number
  completedAt?: number
  status: 'ok' | 'error' | 'pending'
  spans: RequestInsightSpan[]
  fetches: RequestInsightFetch[]
  // Records dropped past the per-request caps.
  omittedSpans?: number
  omittedFetches?: number
}

export type RequestInsightsSnapshot = {
  requests: RequestInsight[]
}

export type RequestInsightDelta = RequestInsight & {
  spanOffset: number
  fetchOffset: number
}

// Only the HMR transport carries window positions. HTTP and MCP snapshots
// continue to expose plain RequestInsight rows.
export type RequestInsightWindow = RequestInsight & { spanWindowStart: number }
export type RequestInsightsWindowSnapshot = {
  requests: RequestInsightWindow[]
}
export type RequestInsightWindowDelta = RequestInsightDelta & {
  spanWindowStart: number
  reset?: true
}

export const MAX_REQUEST_INSIGHT_SPANS = 2000

const MAX_REQUEST_INSIGHT_DELTA_RECORDS = 128

export function createRequestInsightDelta(
  request: RequestInsight,
  spanOffset: number,
  fetchOffset: number
): RequestInsightDelta {
  const spans = request.spans.slice(
    spanOffset,
    spanOffset + MAX_REQUEST_INSIGHT_DELTA_RECORDS
  )
  return {
    ...request,
    spanOffset,
    fetchOffset,
    spans,
    fetches: request.fetches.slice(
      fetchOffset,
      fetchOffset + MAX_REQUEST_INSIGHT_DELTA_RECORDS - spans.length
    ),
  }
}

// The cursor is the next absolute span position to send; fetches never shift.
export function* createRequestInsightWindowDeltas(
  request: RequestInsight,
  spanWindowStart: number,
  cursor: { spanOffset: number; fetchOffset: number }
): Generator<RequestInsightWindowDelta> {
  const spanEnd = spanWindowStart + request.spans.length
  let reset =
    cursor.spanOffset < spanWindowStart ||
    cursor.spanOffset > spanEnd ||
    cursor.fetchOffset > request.fetches.length
  if (reset) {
    cursor.spanOffset = spanWindowStart
    cursor.fetchOffset = 0
  }
  do {
    const delta = createRequestInsightDelta(
      request,
      cursor.spanOffset - spanWindowStart,
      cursor.fetchOffset
    )
    const spanOffset = cursor.spanOffset
    cursor.spanOffset += delta.spans.length
    cursor.fetchOffset += delta.fetches.length
    yield {
      ...delta,
      spanWindowStart,
      spanOffset,
      ...(reset ? { reset: true as const } : {}),
    }
    reset = false
  } while (
    cursor.spanOffset < spanEnd ||
    cursor.fetchOffset < request.fetches.length
  )
}

export const MAX_LIVE_COMPLETED_REQUEST_INSIGHTS = 500

// define-env inlines a number into bundled code; the router sets a string for
// server workers.
export function getMaxLiveCompletedRequestInsights(): number {
  const configured = Number(process.env.__NEXT_REQUEST_INSIGHTS_MAX_REQUESTS)
  return Number.isInteger(configured) && configured > 0
    ? configured
    : MAX_LIVE_COMPLETED_REQUEST_INSIGHTS
}

export function isSameRequestInsightFetch(
  first: RequestInsightFetch,
  second: RequestInsightFetch
): boolean {
  return (
    first.url === second.url &&
    (first.index !== undefined && second.index !== undefined
      ? first.index === second.index
      : first.startTime === second.startTime)
  )
}

export type RequestInsightWithValidations = {
  // Undefined once evicted; its validation renders can outlive it.
  request: RequestInsight | undefined
  instantInsights: RequestInsight[]
}

// Instant Insights names the request it validated; background work has its own source.
export function getRequestInsightRelation(identity: {
  parentRequestId?: string
  source?: RequestInsightSource
}): RequestInsightRelation {
  if (identity.parentRequestId) {
    return {
      kind: 'instant-insights',
      parentRequestId: identity.parentRequestId,
    }
  }
  return {
    kind: identity.source === 'background' ? 'background' : 'request',
    source: identity.source ?? 'unknown',
  }
}

export function findRequestInsight(
  requests: readonly RequestInsight[],
  requestId: string
): RequestInsightWithValidations {
  return {
    request: requests.find((request) => request.requestId === requestId),
    instantInsights: requests.filter(
      (request) => request.parentRequestId === requestId
    ),
  }
}
