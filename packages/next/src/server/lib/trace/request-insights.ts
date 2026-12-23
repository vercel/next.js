import type { AttributeValue } from 'next/dist/compiled/@opentelemetry/api'
import {
  REACT_INCOMPLETE_SPAN_TYPE,
  isSameRequestInsightFetch,
  MAX_LIVE_COMPLETED_REQUEST_INSIGHTS,
  MAX_REQUEST_INSIGHT_SPANS,
  REQUEST_INSIGHT_PROXY_SPAN_TYPE,
  REQUEST_INSIGHT_REQUEST_SPAN_TYPE,
  type RequestInsight,
  type ReactTimingWarning,
  type RequestInsightLiveMetadata,
  type RequestInsightFetch,
  getRequestInsightRelation,
  type RequestInsightSource,
  type RequestInsightSpan,
  type RequestInsightsSnapshot,
  type RequestInsightsWindowSnapshot,
} from '../../../shared/lib/request-insights'
import {
  isRequestInsightsEnabled,
  setLocalSpanExporter,
  type LocalSpanParent,
  type SpanStoreRecord,
} from './span-store'
import { getLatestPageRequestIds } from '../../../shared/lib/request-insights-summary'
import { AppRenderSpan } from './constants'
import {
  RequestInsightCorrelations,
  type DebugRequestIdentity,
  type RequestInsightIdentity,
} from './request-insights-correlation'
export { isRequestInsightsEnabled }

export const REQUEST_INSIGHTS_DISABLED_ERROR =
  'Request Insights is disabled by experimental.requestInsights = false.'

const MAX_REQUEST_INSIGHT_URL_LENGTH = 2048
const MAX_REQUEST_INSIGHT_RAW_URL_LENGTH = 64 * 1024
// Recording is on by default in dev; bound what one request can retain.
const MAX_REQUEST_INSIGHT_FETCHES = 1000
const REQUEST_INSIGHTS_STORE_KEY = Symbol.for('@next/request-insights-store')
const CLIENT_COMPONENT_LOADING_SPAN_TYPE =
  'NextNodeServer.clientComponentLoading'

type RecordedRequest = RequestInsight & RequestInsightLiveMetadata

type RequestInsightsListener = (
  insight: RecordedRequest,
  spanWindowStart: number
) => void

const REDACTED_VALUE = 'redacted'
// The scheme can only start a run of scheme characters, so long runs like
// `a-a-a…` are scanned once instead of once per position.
const ABSOLUTE_URL_IN_TEXT =
  /(?<![a-z\d+.-])[a-z][a-z\d+.-]{0,31}:\/\/[^\s"'<>]+/gi
const SAFE_SPAN_ATTRIBUTE_KEYS = new Set([
  'http.method',
  'http.route',
  'http.status_code',
  'http.url',
  'net.peer.name',
  'net.peer.port',
  'next.fetch.cache_reason',
  'next.fetch.cache_status',
  'next.fetch.idx',
  'next.route',
  'next.request_insights.omitted_spans',
  'next.rsc',
  'next.rsc.kind',
  'next.rsc.render_id',
  'next.rsc.incomplete_reason',
  'next.rsc.environment',
  'next.rsc.observation',
  'next.rsc.outcome',
  'next.rsc.observation_partial',
  'next.rsc.timing',
  'next.segment',
  'next.span_category',
  'next.span_name',
  'next.span_type',
])
class InMemoryRequestInsightsStore {
  // A row can be created after the router selects a route or an Instant
  // Insights render starts. Keep that metadata for the active request only.
  private readonly activeRequests = new Map<
    string,
    DebugRequestIdentity & { matchedRoute?: string }
  >()
  private readonly requests = new Map<string, RecordedRequest>()
  // Track evictions, not late drops. Transport state stays out of snapshots
  // returned to the CLI and MCP.
  private readonly spanWindowStarts = new WeakMap<RequestInsight, number>()
  private readonly requestTimings = new Map<
    string,
    { startTime: number; durationMs: number }
  >()
  private readonly requestOrder: string[] = []
  private readonly completedRequestOrder: string[] = []
  private readonly listeners = new Set<RequestInsightsListener>()
  private readonly correlations = new RequestInsightCorrelations()
  maxCompletedRequests = MAX_LIVE_COMPLETED_REQUEST_INSIGHTS

  startRequest(identity: DebugRequestIdentity): void {
    if (!identity.requestId) {
      return
    }
    const requestId = identity.requestId
    this.correlations.register({ ...identity, requestId })
    if (this.requests.get(requestId)?.completedAt === undefined) {
      this.activeRequests.set(requestId, identity)
    }
  }

  recordSpan(
    span: SpanStoreRecord,
    shouldNotify: boolean = true
  ): RecordedRequest | undefined {
    if (!span.requestId) {
      return
    }

    const recordedSpan = sanitizeRecordedSpan(span)
    const fetch = getFetchInsight(span) ?? undefined
    // A fetch span's URL is the outgoing request, not this one.
    const requestUrl = fetch ? undefined : span.url
    const insight = this.getOrCreateRequest(
      {
        requestId: span.requestId,
        source: span.requestInsightSource,
        proxyStatus: span.requestInsightProxyStatus,
        htmlRequestId: span.htmlRequestId,
        route: span.route,
        url: requestUrl,
      },
      span.startTime ?? span.timestamp
    )
    if (!insight) {
      return
    }

    const spanStartTime = span.startTime ?? span.timestamp
    insight.htmlRequestId = span.htmlRequestId ?? insight.htmlRequestId
    this.updateClassification(
      insight,
      {
        source: span.requestInsightSource,
        proxyStatus: span.requestInsightProxyStatus,
      },
      span
    )
    insight.url = insight.url ?? sanitizeUrl(requestUrl)
    const spanType = span.attributes?.['next.span_type']
    const isRequestSpan =
      spanType === REQUEST_INSIGHT_REQUEST_SPAN_TYPE ||
      span.requestInsightRoot === true
    if (insight.completedAt === undefined) {
      this.updateTiming(insight, spanStartTime, span.durationMs, isRequestSpan)
    }
    // A decoded component failure describes a React interval, not the request.
    if (
      span.category !== 'application' ||
      span.attributes?.['next.rsc.observation'] !== 'decoded'
    ) {
      insight.status =
        insight.status === 'error' || span.status === 'error'
          ? 'error'
          : span.status === 'ok'
            ? 'ok'
            : insight.status
    }

    if (insight.completedAt === undefined) {
      // Spans end children-first, so evicting the oldest keeps every retained
      // span's ancestors. The request span ends last and is always kept.
      insight.spans.push(recordedSpan)
      if (insight.spans.length > MAX_REQUEST_INSIGHT_SPANS) {
        insight.spans.shift()
        this.spanWindowStarts.set(insight, this.getSpanWindowStart(insight) + 1)
        insight.omittedSpans = (insight.omittedSpans ?? 0) + 1
      }
    } else if (insight.spans.length < MAX_REQUEST_INSIGHT_SPANS) {
      insight.spans.push(recordedSpan)
    } else {
      insight.omittedSpans = (insight.omittedSpans ?? 0) + 1
    }
    if (fetch) this.recordFetchForInsight(insight, fetch)

    if (
      span.durationMs !== undefined &&
      (spanType === AppRenderSpan.instantInsights ||
        span.requestInsightRoot === true)
    ) {
      this.complete(insight, spanStartTime + span.durationMs)
    }

    if (shouldNotify) {
      this.notify(insight)
    }
    return insight
  }

  recordSpans(spans: readonly SpanStoreRecord[]): void {
    const updatedInsights = new Set<RequestInsight>()
    for (const span of spans) {
      const insight = this.recordSpan(span, false)
      if (insight) {
        updatedInsights.add(insight)
      }
    }
    for (const insight of updatedInsights) {
      this.notify(insight)
    }
  }

  recordFetch(identity: RequestInsightIdentity, fetch: RequestInsightFetch) {
    if (!identity.requestId) {
      return
    }

    const sanitizedFetch = sanitizeFetchInsight(fetch)
    const fetchStartTime = fetch.startTime ?? getCurrentTimestamp()
    const insight = this.getOrCreateRequest(identity, fetchStartTime)
    if (!insight) {
      return
    }
    if (insight.completedAt === undefined) {
      this.updateTiming(insight, fetchStartTime, fetch.durationMs, false)
    }
    this.recordFetchForInsight(insight, sanitizedFetch)
    this.notify(insight)
  }

  recordClassification(identity: RequestInsightIdentity): void {
    if (!identity.requestId) {
      return
    }

    const insight = this.requests.get(identity.requestId)
    if (!insight) {
      return
    }

    this.updateClassification(insight, identity)
    this.notify(insight)
  }

  recordMatchedRoute(requestId: string, route: string): void {
    const active = this.activeRequests.get(requestId)
    if (!active || active.parentRequestId) {
      return
    }

    this.activeRequests.set(requestId, { ...active, matchedRoute: route })
    const insight = this.requests.get(requestId)
    if (insight && insight.route !== route) {
      insight.route = route
      this.notify(insight)
    }
  }

  completeRequest(identity: RequestInsightIdentity): void {
    if (!identity.requestId) {
      return
    }

    const requestId = identity.requestId
    this.activeRequests.delete(requestId)
    const insight = this.requests.get(requestId)
    if (!insight) {
      this.correlations.remove(requestId)
      return
    }
    if (insight.completedAt !== undefined) {
      return
    }

    this.complete(insight, getCurrentTimestamp())
    this.notify(insight)
  }

  recordReactTimingWarning(
    identity: RequestInsightIdentity,
    warning: ReactTimingWarning
  ): void {
    const insight = this.getOrCreateRequest(identity, warning.startTime)
    if (!insight || insight.reactTimingWarning) return
    insight.reactTimingWarning = warning
    this.notify(insight)
  }

  private getOrderedRequests(): RecordedRequest[] {
    return this.requestOrder.flatMap((id) => this.requests.get(id) ?? [])
  }

  getSnapshot(): RequestInsightsSnapshot {
    return {
      requests: this.getOrderedRequests().map(
        ({ reactTimingWarning, ...request }) =>
          reactTimingWarning
            ? {
                ...request,
                spans: [
                  ...request.spans,
                  projectReactTimingWarning(reactTimingWarning),
                ],
              }
            : request
      ),
    }
  }

  getForDebugRequest(debugRequestId: string, htmlRequestId: string) {
    const context = this.correlations.get(debugRequestId, htmlRequestId)
    if (!context) return undefined
    return {
      identity: context.identity,
      parent: context.parent,
      browserTimings: context.browserTimings,
      insight: this.requests.get(context.identity.requestId),
    }
  }

  setDebugRequestParent(
    identity: RequestInsightIdentity,
    parent: LocalSpanParent
  ) {
    if (
      !identity.requestId ||
      identity.source === 'proxy' ||
      !parent.traceId ||
      !parent.spanId
    )
      return
    const context = this.correlations.getByRequestId(identity.requestId)
    if (context && !context.parent) {
      context.parent = {
        traceId: parent.traceId,
        spanId: parent.spanId,
      }
    }
  }

  getWindowSnapshot(): RequestInsightsWindowSnapshot {
    return {
      requests: this.getOrderedRequests().map((insight) => ({
        ...insight,
        spanWindowStart: this.getSpanWindowStart(insight),
      })),
    }
  }

  private getSpanWindowStart(insight: RequestInsight): number {
    return this.spanWindowStarts.get(insight) ?? 0
  }

  subscribe(listener: RequestInsightsListener): () => void {
    this.listeners.add(listener)
    return () => {
      this.listeners.delete(listener)
    }
  }

  clear(): void {
    this.activeRequests.clear()
    this.requests.clear()
    this.requestTimings.clear()
    this.requestOrder.length = 0
    this.completedRequestOrder.length = 0
    this.correlations.clear()
  }

  private updateTiming(
    insight: RequestInsight,
    startTime: number,
    durationMs: number | undefined,
    isRequestSpan: boolean
  ): void {
    const requestId = insight.requestId
    if (isRequestSpan && durationMs !== undefined) {
      // Keep the start of spans recorded first, such as a cold `compile-path`
      // before `BaseServer.handleRequest`; request spans alone set the end.
      const firstStart = Math.min(insight.startTime, startTime)
      const previousTiming = this.requestTimings.get(requestId) ?? {
        startTime: firstStart,
        durationMs: startTime + durationMs - firstStart,
      }
      const requestStart = Math.min(previousTiming.startTime, startTime)
      const requestTiming = {
        startTime: requestStart,
        durationMs:
          Math.max(
            previousTiming.startTime + previousTiming.durationMs,
            startTime + durationMs
          ) - requestStart,
      }
      this.requestTimings.set(requestId, requestTiming)
      insight.startTime = requestTiming.startTime
      insight.durationMs = requestTiming.durationMs
      return
    }

    const requestTiming = this.requestTimings.get(requestId)
    if (requestTiming) {
      // A span that starts earlier but ends later, like the router's
      // `route to render` parent, still moves the start.
      if (startTime < requestTiming.startTime) {
        requestTiming.durationMs += requestTiming.startTime - startTime
        requestTiming.startTime = startTime
      }
      insight.startTime = requestTiming.startTime
      insight.durationMs = requestTiming.durationMs
      return
    }

    const endTime = startTime + (durationMs ?? 0)
    const requestEndTime = insight.startTime + (insight.durationMs ?? 0)
    insight.startTime = Math.min(insight.startTime, startTime)
    insight.durationMs = Math.max(requestEndTime, endTime) - insight.startTime
  }

  private notify(insight: RecordedRequest): void {
    for (const listener of this.listeners) {
      listener(insight, this.getSpanWindowStart(insight))
    }
  }

  private getOrCreateRequest(
    identity: RequestInsightIdentity,
    startTime: number
  ): RecordedRequest | undefined {
    const requestId = identity.requestId!
    let insight = this.requests.get(requestId)

    if (!insight) {
      const start = this.activeRequests.get(requestId)
      // Only request start can authorize a new row. Missing history may have
      // been discarded, even when a late span still carries its request ID.
      if (!start) {
        return
      }
      const relation = getRequestInsightRelation({
        source: identity.source,
        parentRequestId: start.parentRequestId,
      })
      insight = {
        ...relation,
        requestId,
        proxyStatus: identity.proxyStatus,
        htmlRequestId: identity.htmlRequestId ?? requestId,
        route: start.matchedRoute ?? identity.route ?? start.route,
        url: sanitizeUrl(identity.url),
        startTime,
        status: 'pending',
        spans: [],
        fetches: [],
      }
      this.requests.set(requestId, insight)
      this.requestOrder.push(requestId)
    }

    insight.htmlRequestId = identity.htmlRequestId ?? insight.htmlRequestId
    this.updateClassification(insight, identity)
    insight.route = insight.route ?? identity.route
    insight.url = insight.url ?? sanitizeUrl(identity.url)
    if (insight.completedAt === undefined) {
      insight.startTime = Math.min(insight.startTime, startTime)
    }

    return insight
  }

  private updateClassification(
    insight: RequestInsight,
    identity: RequestInsightIdentity,
    span?: SpanStoreRecord
  ): void {
    if (insight.kind === 'request') {
      const source = identity.source ?? getSourceFromSpan(span)
      insight.source = refineSource(insight.source, source)
    }
    insight.proxyStatus = identity.proxyStatus ?? insight.proxyStatus
  }

  private recordFetchForInsight(
    insight: RequestInsight,
    sanitizedFetch: RequestInsightFetch
  ): void {
    if (
      insight.fetches.some((existingFetch) =>
        isSameRequestInsightFetch(existingFetch, sanitizedFetch)
      )
    ) {
      return
    }
    if (insight.fetches.length >= MAX_REQUEST_INSIGHT_FETCHES) {
      insight.omittedFetches = (insight.omittedFetches ?? 0) + 1
      return
    }
    insight.fetches.push(sanitizedFetch)
  }

  private complete(insight: RequestInsight, completedAt: number): void {
    if (insight.completedAt !== undefined) {
      return
    }

    const requestId = insight.requestId
    this.activeRequests.delete(requestId)
    insight.completedAt = completedAt
    this.completedRequestOrder.push(requestId)

    const requestIndex = this.requestOrder.indexOf(requestId)
    if (requestIndex !== -1) {
      this.requestOrder.splice(requestIndex, 1)
      this.requestOrder.push(requestId)
    }

    const { maxCompletedRequests } = this
    if (this.completedRequestOrder.length <= maxCompletedRequests) {
      return
    }
    const retained = getLatestPageRequestIds(
      this.completedRequestOrder.flatMap((id) => this.requests.get(id) ?? [])
    )
    while (this.completedRequestOrder.length > maxCompletedRequests) {
      const evictIndex = this.completedRequestOrder.findIndex(
        (id) => !retained.has(id)
      )
      // Latest HTML and RSC page requests outlive the cap, matching the overlay.
      if (evictIndex === -1) break
      const [evictedRequestId] = this.completedRequestOrder.splice(
        evictIndex,
        1
      )
      if (evictedRequestId) {
        this.correlations.remove(evictedRequestId)
        this.requests.delete(evictedRequestId)
        this.requestTimings.delete(evictedRequestId)
        const completedIndex = this.requestOrder.indexOf(evictedRequestId)
        if (completedIndex !== -1) {
          this.requestOrder.splice(completedIndex, 1)
        }
      }
    }
  }
}

export function setRequestInsightsMaxRequests(
  maxRequests: number = MAX_LIVE_COMPLETED_REQUEST_INSIGHTS
): void {
  getRequestInsightsStore().maxCompletedRequests = maxRequests
}

export function registerRequestInsightsExporter(): void {
  setLocalSpanExporter({
    isEnabled: isRequestInsightsEnabled,
    export(spans) {
      getRequestInsightsStore().recordSpans(
        spans.filter(
          (span) =>
            span.attributes?.['next.span_type'] !==
            CLIENT_COMPONENT_LOADING_SPAN_TYPE
        )
      )
    },
  })
}

// CLI and MCP clients still consume the warning as a span. The live
// protocol keeps it out of the evictable window and out of cursor arithmetic.
function projectReactTimingWarning(
  warning: ReactTimingWarning
): RequestInsightSpan {
  return {
    name: REACT_INCOMPLETE_SPAN_TYPE,
    category: 'application',
    startTime: warning.startTime,
    traceId: warning.traceId,
    spanId: warning.spanId,
    parentSpanId: warning.parentSpanId,
    attributes: {
      'next.span_type': REACT_INCOMPLETE_SPAN_TYPE,
      'next.span_name': 'Some decoded React observations were dropped',
      'next.span_category': 'application',
      'next.rsc.render_id': warning.renderId,
      'next.rsc.observation': 'decoded',
      'next.rsc.observation_partial': true,
      'next.rsc.incomplete_reason': warning.reason,
    },
  }
}

function sanitizeRecordedSpan(span: SpanStoreRecord): RequestInsightSpan {
  // Spans from the user's own OpenTelemetry SDK are opted in by registering
  // the processor, so they keep every attribute apart from URL secrets.
  const isUserOpenTelemetrySpan = span.category === 'opentelemetry'
  return {
    name: sanitizeSpanName(span),
    category: span.category,
    startTime: span.startTime ?? span.timestamp,
    durationMs: span.durationMs,
    status: span.status,
    traceId: span.traceId,
    spanId: span.spanId,
    parentSpanId: span.parentSpanId,
    ...(isUserOpenTelemetrySpan
      ? {
          attributes: redactOpenTelemetryUrls(span.attributes),
          links: span.links?.map((link) => ({
            ...link,
            attributes: redactOpenTelemetryUrls(link.attributes),
          })),
          events: span.events?.map((event) => ({
            ...event,
            name: redactUrls(event.name),
            attributes: redactOpenTelemetryUrls(event.attributes),
          })),
        }
      : {
          attributes: sanitizeSpanAttributes(span.attributes),
          links: sanitizeSpanLinks(span.links),
          events: sanitizeSpanEvents(span.events),
        }),
    error:
      isUserOpenTelemetrySpan && span.error
        ? {
            type: span.error.type && redactUrls(span.error.type),
            message: span.error.message && redactUrls(span.error.message),
          }
        : span.error,
  }
}

function refineSource(
  current: RequestInsightSource,
  candidate: RequestInsightSource | undefined
): RequestInsightSource {
  if (!candidate || candidate === 'unknown') {
    return current
  }
  if (
    candidate === 'app-route' ||
    candidate === 'pages-api' ||
    candidate === 'image' ||
    candidate === 'asset'
  ) {
    return candidate
  }
  if (current === 'unknown' || current === 'proxy') {
    return candidate
  }
  return current
}

export function recordRequestInsightSpan(span: SpanStoreRecord): void {
  if (!shouldRecordRequestInsightSpan(span)) {
    return
  }

  getRequestInsightsStore().recordSpan(span)
}

export function shouldRecordRequestInsightSpan(span: SpanStoreRecord): boolean {
  return (
    span.attributes?.['next.span_type'] !== CLIENT_COMPONENT_LOADING_SPAN_TYPE
  )
}

export function recordRequestInsightFetch(
  identity: RequestInsightIdentity,
  fetch: RequestInsightFetch
): void {
  getRequestInsightsStore().recordFetch(identity, fetch)
}

export function recordRequestInsightSource(
  identity: RequestInsightIdentity,
  source: RequestInsightSource
): void {
  getRequestInsightsStore().recordClassification({ ...identity, source })
}

export function recordRequestInsightMatchedRoute(
  requestId: string,
  route: string
): void {
  getRequestInsightsStore().recordMatchedRoute(requestId, route)
}

export function completeRequestInsight(identity: RequestInsightIdentity): void {
  getRequestInsightsStore().completeRequest(identity)
}

export function startRequestInsight(identity: DebugRequestIdentity): void {
  if (isRequestInsightsEnabled()) {
    getRequestInsightsStore().startRequest(identity)
  }
}

export function getRequestInsightForDebugRequest(
  debugRequestId: string,
  htmlRequestId: string
) {
  if (!isRequestInsightsEnabled()) return undefined
  return getRequestInsightsStore().getForDebugRequest(
    debugRequestId,
    htmlRequestId
  )
}

export function setRequestInsightRootParent(
  identity: RequestInsightIdentity | undefined,
  parent: LocalSpanParent | undefined
): void {
  if (isRequestInsightsEnabled() && identity && parent) {
    getRequestInsightsStore().setDebugRequestParent(identity, parent)
  }
}

export function recordRequestInsightReactTimingWarning(
  identity: RequestInsightIdentity,
  warning: ReactTimingWarning
): void {
  if (isRequestInsightsEnabled() && identity.requestId) {
    getRequestInsightsStore().recordReactTimingWarning(identity, warning)
  }
}

export function getRequestInsightsSnapshot(): RequestInsightsSnapshot {
  return getRequestInsightsStore().getSnapshot()
}

export function getRequestInsightsWindowSnapshot(): RequestInsightsWindowSnapshot {
  return getRequestInsightsStore().getWindowSnapshot()
}

export function subscribeRequestInsights(
  listener: RequestInsightsListener
): () => void {
  return getRequestInsightsStore().subscribe(listener)
}

export function clearRequestInsightsForTest(): void {
  getRequestInsightsStore().clear()
}

function getRequestInsightsStore(): InMemoryRequestInsightsStore {
  const globalStore = globalThis as typeof globalThis & {
    [REQUEST_INSIGHTS_STORE_KEY]?: InMemoryRequestInsightsStore
  }

  return (globalStore[REQUEST_INSIGHTS_STORE_KEY] ??=
    new InMemoryRequestInsightsStore())
}

function getFetchInsight(span: SpanStoreRecord): RequestInsightFetch | null {
  const attributes = span.attributes

  if (!attributes || attributes['next.span_type'] !== 'AppRender.fetch') {
    return null
  }

  return {
    url: sanitizeUrl(getStringAttribute(attributes['http.url']) ?? span.url),
    method: getStringAttribute(attributes['http.method']),
    statusCode: getNumberAttribute(attributes['http.status_code']),
    startTime: span.startTime ?? span.timestamp,
    durationMs: span.durationMs,
    cacheStatus: getStringAttribute(attributes['next.fetch.cache_status']),
    cacheReason: getStringAttribute(attributes['next.fetch.cache_reason']),
    index: getNumberAttribute(attributes['next.fetch.idx']),
  }
}

function getSourceFromSpan(
  span: SpanStoreRecord | undefined
): RequestInsightSource | undefined {
  if (!span) {
    return undefined
  }

  const spanType = getStringAttribute(span.attributes?.['next.span_type'])
  if (spanType === 'AppRouteRouteHandlers.runHandler') {
    return 'app-route'
  }
  if (spanType === 'Node.runHandler') {
    return 'pages-api'
  }
  if (spanType === 'NextNodeServer.imageOptimizer') {
    return 'image'
  }
  if (spanType === REQUEST_INSIGHT_REQUEST_SPAN_TYPE) {
    return 'page'
  }
  if (spanType === REQUEST_INSIGHT_PROXY_SPAN_TYPE) {
    return 'proxy'
  }
  return undefined
}

function sanitizeFetchInsight(fetch: RequestInsightFetch): RequestInsightFetch {
  return {
    ...fetch,
    url: sanitizeUrl(fetch.url),
  }
}

function getCurrentTimestamp(): number {
  return performance.timeOrigin + performance.now()
}

function sanitizeSpanAttributes(
  attributes: SpanStoreRecord['attributes']
): SpanStoreRecord['attributes'] {
  if (!attributes) {
    return undefined
  }

  const sanitized: NonNullable<SpanStoreRecord['attributes']> = {}
  const sanitizedFetchSpanName =
    attributes['next.span_type'] === 'AppRender.fetch'
      ? getSanitizedFetchSpanName(attributes)
      : undefined
  for (const [key, value] of Object.entries(attributes)) {
    if (!SAFE_SPAN_ATTRIBUTE_KEYS.has(key)) {
      continue
    }

    sanitized[key] =
      key === 'http.url'
        ? sanitizeUrlAttribute(value)
        : key === 'next.span_name' && sanitizedFetchSpanName
          ? sanitizedFetchSpanName
          : value
  }

  return Object.keys(sanitized).length > 0 ? sanitized : undefined
}

function sanitizeSpanName(span: SpanStoreRecord): string {
  if (span.attributes?.['next.span_type'] === 'AppRender.fetch') {
    return getSanitizedFetchSpanName(span.attributes, span.url)
  }
  return span.category === 'opentelemetry' ? redactUrls(span.name) : span.name
}

// The dev endpoint and MCP are reachable from the network, so drop URL
// credentials and query strings from SDK spans.
function redactUrls(text: string): string {
  return text.replace(
    ABSOLUTE_URL_IN_TEXT,
    (url) => sanitizeUrl(url) ?? REDACTED_VALUE
  )
}

function redactOpenTelemetryUrls(
  attributes: SpanStoreRecord['attributes']
): SpanStoreRecord['attributes'] {
  return (
    attributes &&
    Object.fromEntries(
      Object.entries(attributes).map(([key, value]) => {
        if (key === 'url.query') {
          return [key, REDACTED_VALUE]
        }
        const redact = key === 'http.target' ? sanitizeUrlAttribute : redactUrls
        if (typeof value === 'string') {
          return [key, redact(value)]
        }
        if (
          Array.isArray(value) &&
          value.every(
            (item): item is string | null | undefined =>
              item == null || typeof item === 'string'
          )
        ) {
          return [
            key,
            value.map((item) =>
              typeof item === 'string' ? redact(item) : item
            ),
          ]
        }
        return [key, value]
      })
    )
  )
}

function getSanitizedFetchSpanName(
  attributes: NonNullable<SpanStoreRecord['attributes']>,
  fallbackUrl?: string
): string {
  const method = getStringAttribute(attributes['http.method'])
  const url = sanitizeUrl(
    getStringAttribute(attributes['http.url']) ?? fallbackUrl
  )
  return ['fetch', method, url].filter(Boolean).join(' ')
}

function sanitizeSpanEvents(
  events: SpanStoreRecord['events']
): SpanStoreRecord['events'] {
  return events?.map((event) => ({
    ...event,
    attributes: sanitizeSpanAttributes(event.attributes),
  }))
}

function sanitizeSpanLinks(
  links: SpanStoreRecord['links']
): SpanStoreRecord['links'] {
  return links?.map((link) => ({
    ...link,
    attributes: sanitizeSpanAttributes(link.attributes),
  }))
}

function sanitizeUrlAttribute(value: AttributeValue): AttributeValue {
  return typeof value === 'string' ? (sanitizeUrl(value) ?? '') : value
}

function sanitizeUrl(value: string | undefined): string | undefined {
  if (!value) {
    return value
  }

  if (value.length > MAX_REQUEST_INSIGHT_RAW_URL_LENGTH) {
    return undefined
  }

  const isProtocolRelativeUrl = value.startsWith('//')
  const isRootRelativeUrl = !isProtocolRelativeUrl && value.startsWith('/')
  const hasProtocol = /^[a-z][a-z\d+.-]*:/i.test(value)

  if (!isProtocolRelativeUrl && !isRootRelativeUrl && !hasProtocol) {
    return undefined
  }

  try {
    const url =
      isProtocolRelativeUrl || isRootRelativeUrl
        ? new URL(value, 'http://n')
        : new URL(value)

    if (
      url.protocol !== 'http:' &&
      url.protocol !== 'https:' &&
      !isProtocolRelativeUrl &&
      !isRootRelativeUrl
    ) {
      return `${url.protocol}${REDACTED_VALUE}`
    }

    url.username = ''
    url.password = ''
    url.hash = ''

    const hasApplicationQuery = Array.from(url.searchParams.keys()).some(
      (name) => name !== '_rsc'
    )
    url.search = hasApplicationQuery ? `?query=${REDACTED_VALUE}` : ''

    const sanitizedUrl = isProtocolRelativeUrl
      ? `//${url.host}${url.pathname}${url.search}`
      : isRootRelativeUrl
        ? `${url.pathname}${url.search}`
        : url.href

    return truncateText(sanitizedUrl, MAX_REQUEST_INSIGHT_URL_LENGTH)
  } catch {
    return undefined
  }
}

function truncateText(value: string, maxLength: number): string {
  if (value.length <= maxLength) {
    return value
  }

  let end = Math.max(0, maxLength - 1)
  if (end > 0) {
    const lastCharCode = value.charCodeAt(end - 1)
    if (lastCharCode >= 0xd800 && lastCharCode <= 0xdbff) {
      end--
    }
  }
  return `${value.slice(0, end)}…`
}

function getStringAttribute(value: AttributeValue | undefined) {
  return typeof value === 'string' ? value : undefined
}

function getNumberAttribute(value: AttributeValue | undefined) {
  return typeof value === 'number' ? value : undefined
}
