import {
  MAX_LIVE_COMPLETED_REQUEST_INSIGHTS,
  MAX_REQUEST_INSIGHT_SPANS,
  type RequestInsight,
  type RequestInsightDelta,
  type RequestInsightWindowDelta,
} from './request-insights'
import { getLatestPageRequestIds } from './request-insights-summary'

export type LiveRequestInsight = RequestInsight & { spanWindowStart?: number }
export type LiveRequestInsightsSnapshot = { requests: LiveRequestInsight[] }

type Cursor = { spanOffset: number; fetchOffset: number }
const MAX_DELTA_RECORDS = 128

export function createRequestInsightDelta(
  request: RequestInsight,
  spanOffset: number,
  fetchOffset: number
): RequestInsightDelta {
  const spans = request.spans.slice(spanOffset, spanOffset + MAX_DELTA_RECORDS)
  return {
    ...request,
    spanOffset,
    fetchOffset,
    spans,
    fetches: request.fetches.slice(
      fetchOffset,
      fetchOffset + MAX_DELTA_RECORDS - spans.length
    ),
  }
}

// The cursor identifies the next absolute span and append-only fetch positions.
export function* createRequestInsightWindowDeltas(
  request: RequestInsight,
  spanWindowStart: number,
  cursor: Cursor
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

export function createRequestInsightsPublisher(
  publish: (delta: RequestInsightWindowDelta) => void
) {
  const cursors = new WeakMap<RequestInsight, Cursor>()
  return (request: RequestInsight, spanWindowStart: number) => {
    let cursor = cursors.get(request)
    if (!cursor) {
      cursor = { spanOffset: 0, fetchOffset: 0 }
      cursors.set(request, cursor)
    }
    for (const delta of createRequestInsightWindowDeltas(
      request,
      spanWindowStart,
      cursor
    )) {
      publish(delta)
    }
  }
}

function isPosition(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
}

export function isValidRequestInsightsSnapshot(
  snapshot: LiveRequestInsightsSnapshot,
  requireWindow = false
): boolean {
  return (
    snapshot != null &&
    Array.isArray(snapshot.requests) &&
    snapshot.requests.every((request) => {
      if (
        !request ||
        typeof request.requestId !== 'string' ||
        !Array.isArray(request.fetches) ||
        !Array.isArray(request.spans)
      )
        return false
      if (!('spanWindowStart' in request)) return !requireWindow
      const start = request.spanWindowStart
      return (
        isPosition(start) &&
        isPosition(start + request.spans.length) &&
        request.spans.length <= MAX_REQUEST_INSIGHT_SPANS
      )
    })
  )
}

type Update = {
  request: RequestInsight
  mode: 'legacy' | 'window'
  start: number
  spanOffset: number
  fetchOffset: number
  reset: boolean
}

// Interpret legacy append-only frames here, not in the state transition.
function normalizeUpdate(
  mode: Update['mode'],
  delta: RequestInsightDelta | RequestInsightWindowDelta
): Update | undefined {
  if (
    !delta ||
    typeof delta !== 'object' ||
    typeof delta.requestId !== 'string' ||
    !Array.isArray(delta.spans) ||
    !Array.isArray(delta.fetches)
  )
    return
  const { spanOffset, fetchOffset, ...payload } = delta
  const window = 'spanWindowStart' in payload ? payload : undefined
  if (Boolean(window) !== (mode === 'window')) return
  const start = window?.spanWindowStart ?? 0
  const reset = window && 'reset' in window ? window.reset : false
  if (
    !isPosition(spanOffset) ||
    !isPosition(fetchOffset) ||
    (window && !isPosition(window.spanWindowStart)) ||
    spanOffset < start ||
    !isPosition(spanOffset + delta.spans.length) ||
    !isPosition(fetchOffset + delta.fetches.length)
  )
    return
  if (
    window &&
    (spanOffset + delta.spans.length - start > MAX_REQUEST_INSIGHT_SPANS ||
      ('reset' in window &&
        (reset !== true || spanOffset !== start || fetchOffset !== 0)))
  )
    return
  if (window) {
    const { spanWindowStart: _start, reset: _reset, ...request } = window
    return {
      request,
      mode,
      start,
      spanOffset,
      fetchOffset,
      reset: reset === true,
    }
  }
  return {
    request: payload,
    mode,
    start,
    spanOffset,
    fetchOffset,
    reset: false,
  }
}

type Result =
  | { kind: 'applied'; requests: LiveRequestInsight[] }
  | { kind: 'stale' | 'gap' }

export function applyRequestInsightsUpdate(
  current: readonly LiveRequestInsight[],
  mode: Update['mode'],
  delta: RequestInsightDelta | RequestInsightWindowDelta
): Result {
  const update = normalizeUpdate(mode, delta)
  if (!update) return { kind: 'gap' }
  const { request, start, spanOffset, fetchOffset, reset } = update
  const index = current.findIndex(
    (entry) => entry.requestId === request.requestId
  )
  const previous = current[index]
  if (
    mode === 'legacy' &&
    (previous?.spanWindowStart !== undefined ||
      (request.omittedSpans ?? 0) > 0 ||
      (previous?.omittedSpans ?? 0) > 0)
  ) {
    return { kind: 'gap' }
  }

  const previousStart = previous?.spanWindowStart ?? 0
  if (start < previousStart) return { kind: 'stale' }
  let spans = previous?.spans ?? []
  let fetches = previous?.fetches ?? []
  let end = previousStart + spans.length
  const hasGap =
    end < spanOffset ||
    fetches.length < fetchOffset ||
    (mode === 'window' &&
      previous !== undefined &&
      previous.spanWindowStart === undefined)
  if (hasGap) {
    if (!reset && (previous || spanOffset !== start || fetchOffset !== 0))
      return { kind: 'gap' }
    spans = []
    fetches = []
    end = start
  } else if (start === previousStart) {
    const nextEnd = spanOffset + request.spans.length
    const nextFetchEnd = fetchOffset + request.fetches.length
    if (
      nextEnd <= end &&
      nextFetchEnd <= fetches.length &&
      (nextEnd < end || nextFetchEnd < fetches.length)
    )
      return { kind: 'stale' }
  }

  const keptSpans =
    !hasGap && start > previousStart
      ? spans.slice(start - previousStart)
      : spans
  const addedSpans = request.spans.slice(end - spanOffset)
  if (
    mode === 'window' &&
    keptSpans.length + addedSpans.length > MAX_REQUEST_INSIGHT_SPANS
  ) {
    return { kind: 'gap' }
  }
  const insight: LiveRequestInsight = {
    ...request,
    ...(mode === 'window' ? { spanWindowStart: start } : {}),
    completedAt: previous?.completedAt ?? request.completedAt,
    status: previous?.status === 'error' ? 'error' : request.status,
    spans: addedSpans.length ? [...keptSpans, ...addedSpans] : keptSpans,
    fetches:
      fetches.length < fetchOffset + request.fetches.length
        ? [...fetches, ...request.fetches.slice(fetches.length - fetchOffset)]
        : fetches,
  }
  return {
    kind: 'applied',
    requests: retainRequestInsights(current, insight, index),
  }
}

function retainRequestInsights(
  current: readonly LiveRequestInsight[],
  insight: LiveRequestInsight,
  index: number
): LiveRequestInsight[] {
  const requests = [...current]
  if (index === -1) {
    requests.push(insight)
  } else if (
    current[index].completedAt === undefined &&
    insight.completedAt !== undefined
  ) {
    requests.splice(index, 1)
    requests.push(insight)
  } else {
    requests[index] = insight
  }
  const completed = requests.filter(
    (request) => request.completedAt !== undefined
  )
  let excess = completed.length - MAX_LIVE_COMPLETED_REQUEST_INSIGHTS
  if (excess <= 0) return requests
  const retained = getLatestPageRequestIds(completed)
  return requests.filter((request) => {
    if (
      request.completedAt === undefined ||
      excess <= 0 ||
      retained.has(request.requestId)
    )
      return true
    excess--
    return false
  })
}
