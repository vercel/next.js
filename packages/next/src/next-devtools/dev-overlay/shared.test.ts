import { createUnrenderedSegmentError } from '../../shared/lib/instant-messages'
import {
  createDynamicBodyError,
  createDynamicBodyErrorInNavigation,
  createLinkBodyErrorInNavigation,
  createNavigationMetadataError,
  createPrefetchViewportError,
  createRuntimeBodyError,
  createRuntimeBodyErrorInNavigation,
} from '../../server/app-render/blocking-route-messages'
import {
  getInstantErrorRoute,
  mergeErrorEvent,
  routeTemplateMatchesPath,
} from './shared'
import {
  applyRequestInsightsUpdate,
  createRequestInsightDelta,
  isValidRequestInsightsSnapshot,
  type LiveRequestInsight,
} from '../../shared/lib/request-insights-live'
import {
  MAX_LIVE_COMPLETED_REQUEST_INSIGHTS,
  type RequestInsight,
  type RequestInsightDelta,
  type RequestInsightWindowDelta,
} from '../shared/request-insights'
import type { RuntimeErrorEvent } from './container/runtime-error/render-error'

function updateRequestInsights(
  requests: LiveRequestInsight[],
  update: RequestInsight | RequestInsightDelta | RequestInsightWindowDelta
) {
  const delta =
    'spanOffset' in update
      ? update
      : { ...update, spanOffset: 0, fetchOffset: 0 }
  const result = applyRequestInsightsUpdate(
    requests,
    'spanWindowStart' in delta ? 'window' : 'legacy',
    delta
  )
  return result.kind === 'applied'
    ? result.requests
    : result.kind === 'stale'
      ? requests
      : null
}

const STATIC_ROUTE = '/example'
const DYNAMIC_ROUTE_TEMPLATE = '/posts/[slug]'
const CATCH_ALL_ROUTE_TEMPLATE = '/docs/[...slug]'

function createRequestInsight(
  durationMs: number
): RequestInsight & { kind: 'request' } {
  return {
    requestId: 'shared-request',
    kind: 'request',
    source: 'page',
    htmlRequestId: 'shared-html',
    route: '/dashboard',
    startTime: 100,
    durationMs,
    status: 'ok',
    spans: [],
    fetches: [],
  }
}

function createErrorEvent(
  id: number,
  error: Error,
  isFatal: boolean = false
): RuntimeErrorEvent {
  return {
    id,
    error,
    frames: [],
    type: isFatal ? 'runtime' : 'console',
    isFatal,
    boundary: undefined,
  }
}

const noOwnerStack = () => null

describe('mergeErrorEvent', () => {
  it('keeps errors with different messages when their stacks match', () => {
    const firstError = new Error('first')
    const secondError = new Error('second')
    firstError.stack = secondError.stack = 'shared stack'
    const first = createErrorEvent(0, firstError)
    const second = createErrorEvent(1, secondError)

    expect(mergeErrorEvent([first], second, noOwnerStack)).toEqual([
      first,
      second,
    ])
  })

  it('dedupes stacks that only differ below the StrictMode frame', () => {
    const firstError = new Error('repeated')
    const secondError = new Error('repeated')
    firstError.stack =
      'Error: repeated\n at Component\n at Object.react_stack_bottom_frame (react.js:1:1)\n at first pass'
    secondError.stack =
      'Error: repeated\n at Component\n at Object.react_stack_bottom_frame (react.js:1:1)\n at second pass'
    const first = createErrorEvent(0, firstError)
    const events = [first]

    expect(
      mergeErrorEvent(events, createErrorEvent(1, secondError), noOwnerStack)
    ).toBe(events)
  })

  it('preserves occurrences caught by different boundaries', () => {
    const error = new Error('same error')
    const first = {
      ...createErrorEvent(0, error),
      boundary: { kind: 'custom' as const, name: 'Boundary' },
    }
    const second = {
      ...createErrorEvent(1, error, true),
      boundary: { kind: 'default-global' as const },
    }
    expect(mergeErrorEvent([first], second, noOwnerStack)).toEqual([
      first,
      second,
    ])
  })

  it('promotes an uncaught console report to a fatal boundary occurrence', () => {
    const error = new Error('reused')
    const first = createErrorEvent(4, error)
    const fatal = {
      ...createErrorEvent(5, error, true),
      boundary: { kind: 'default-global' as const },
    }
    const promoted = mergeErrorEvent([first], fatal, noOwnerStack)
    expect(promoted).toEqual([{ ...fatal, id: first.id }])
    expect(mergeErrorEvent(promoted, { ...fatal, id: 6 }, noOwnerStack)).toBe(
      promoted
    )
  })

  it('promotes a fatal duplicate while preserving its id', () => {
    const firstError = new Error('repeated')
    const fatalError = new Error('repeated')
    firstError.stack = fatalError.stack = 'shared stack'
    const first = createErrorEvent(4, firstError)
    const fatal = createErrorEvent(5, fatalError, true)

    expect(mergeErrorEvent([first], fatal, noOwnerStack)).toEqual([
      { ...fatal, id: first.id },
    ])
  })
})

describe('updateRequestInsights', () => {
  it('serializes new spans once instead of resending the growing request', () => {
    const request = createRequestInsight(25)
    const updates = []
    let firstHalfBytes = 0
    let totalBytes = 0
    for (let index = 0; index < 200; index++) {
      request.spans.push({
        category: 'application' as const,
        name: 'render component',
        startTime: 100,
        spanId: String(index),
      })
      const update = createRequestInsightDelta(request, index, 0)
      updates.push(update)
      totalBytes += Buffer.byteLength(JSON.stringify(update), 'utf8')
      if (index === 99) firstHalfBytes = totalBytes
    }

    expect(updates.every((update) => update.spans.length === 1)).toBe(true)
    expect(totalBytes).toBeLessThan(firstHalfBytes * 2.1)
    expect(updates[0].spans).toEqual([
      {
        category: 'application' as const,
        name: 'render component',
        startTime: 100,
        spanId: '0',
      },
    ])
  })

  it('splits large batches into bounded deltas without losing records', () => {
    const request = createRequestInsight(25)
    request.spans = Array.from({ length: 300 }, (_, index) => ({
      category: 'application' as const,
      name: `span ${index}`,
      startTime: index,
    }))
    request.fetches = Array.from({ length: 150 }, (_, index) => ({
      url: `/data/${index}`,
      startTime: index,
    }))
    let requests: RequestInsight[] = []
    let spanOffset = 0
    let fetchOffset = 0
    while (
      spanOffset < request.spans.length ||
      fetchOffset < request.fetches.length
    ) {
      const delta = createRequestInsightDelta(request, spanOffset, fetchOffset)
      expect(delta.spans.length + delta.fetches.length).toBeGreaterThan(0)
      expect(delta.spans.length + delta.fetches.length).toBeLessThanOrEqual(128)
      requests = updateRequestInsights(requests, delta)!
      spanOffset += delta.spans.length
      fetchOffset += delta.fetches.length
    }
    expect(requests).toEqual([request])
  })

  it('appends only the unseen portion of a delta after a snapshot', () => {
    const firstSpan = {
      category: 'application' as const,
      name: 'first',
      startTime: 100,
    }
    const secondSpan = {
      category: 'application' as const,
      name: 'second',
      startTime: 110,
    }
    const thirdSpan = {
      category: 'application' as const,
      name: 'third',
      startTime: 120,
    }
    const firstFetch = { url: '/first', startTime: 100 }
    const secondFetch = { url: '/second', startTime: 120 }
    const snapshot = {
      ...createRequestInsight(25),
      spans: [firstSpan, secondSpan],
      fetches: [firstFetch],
    }
    const delta = {
      ...snapshot,
      spanOffset: 1,
      fetchOffset: 0,
      spans: [secondSpan, thirdSpan],
      fetches: [firstFetch, secondFetch],
    }
    const updated = updateRequestInsights([snapshot], delta)!

    expect(updated[0].spans).toEqual([firstSpan, secondSpan, thirdSpan])
    expect(updated[0].fetches).toEqual([firstFetch, secondFetch])
    expect(updateRequestInsights(updated, delta)).toEqual(updated)
    expect(snapshot.spans).toEqual([firstSpan, secondSpan])
    expect(snapshot.fetches).toEqual([firstFetch])
  })

  it('preserves span and fetch arrays when only metadata changes', () => {
    const previous = {
      ...createRequestInsight(25),
      spans: [
        { category: 'application' as const, name: 'render', startTime: 100 },
      ],
      fetches: [{ url: '/data', startTime: 100 }],
    }
    const update = {
      ...previous,
      completedAt: 150,
      spanOffset: 1,
      fetchOffset: 1,
      spans: [],
      fetches: [],
    }
    const [completed] = updateRequestInsights([previous], update)!

    expect(completed.completedAt).toBe(150)
    expect(completed.spans).toBe(previous.spans)
    expect(completed.fetches).toBe(previous.fetches)
  })

  it('keeps completed requests in completion order after late updates', () => {
    const first = {
      ...createRequestInsight(25),
      requestId: 'first',
      completedAt: 100,
    }
    const second = { ...first, requestId: 'second', completedAt: 110 }
    const lateUpdate = {
      ...first,
      spanOffset: 0,
      fetchOffset: 0,
      spans: [
        { category: 'application' as const, name: 'late work', startTime: 120 },
      ],
    }

    expect(
      updateRequestInsights([first, second], lateUpdate)!.map(
        (request) => request.requestId
      )
    ).toEqual(['first', 'second'])
  })

  it('waits for the initial snapshot when a delta starts after missing records', () => {
    const delta = {
      ...createRequestInsight(25),
      spanOffset: 5,
      fetchOffset: 0,
      spans: [
        { category: 'application' as const, name: 'late work', startTime: 120 },
      ],
    }
    expect(updateRequestInsights([], delta)).toBeNull()
  })

  it('reconciles overlapping absolute updates after SYNC without reviving evicted spans', () => {
    const span = (index: number) => ({
      name: `work ${index}`,
      category: 'application' as const,
      startTime: index,
    })
    const snapshot = {
      ...createRequestInsight(25),
      spanWindowStart: 4,
      spans: [span(4), span(5), span(6)],
      fetches: [{ url: '/data' }],
      omittedSpans: 4,
    }
    expect(isValidRequestInsightsSnapshot({ requests: [snapshot] })).toBe(true)
    const update = {
      ...snapshot,
      spanWindowStart: 5,
      spanOffset: 6,
      fetchOffset: 1,
      spans: [span(6), span(7)],
      fetches: [],
      omittedSpans: 5,
    }
    const latest = updateRequestInsights([snapshot], update)!
    expect(latest[0].spans).toEqual([span(5), span(6), span(7)])
    expect(latest[0].fetches).toEqual(snapshot.fetches)
    expect(updateRequestInsights(latest, update)).toEqual(latest)
    expect(
      updateRequestInsights(latest, {
        ...snapshot,
        spanOffset: 5,
        fetchOffset: 0,
      })
    ).toEqual(latest)
    expect(
      updateRequestInsights(latest, { ...update, spanOffset: 9 })
    ).toBeNull()
    expect(
      updateRequestInsights(latest, { ...update, spanOffset: -1 })
    ).toBeNull()
    expect(
      updateRequestInsights(latest, { ...update, fetchOffset: 2 })
    ).toBeNull()
    expect(updateRequestInsights(latest, { ...update, reset: true })).toBeNull()
    expect(
      updateRequestInsights(latest, {
        ...createRequestInsight(25),
        spanOffset: 0,
        fetchOffset: 0,
      })
    ).toBeNull()
    expect(
      updateRequestInsights([], {
        ...createRequestInsight(25),
        spanOffset: 0,
        fetchOffset: 0,
        omittedSpans: 2,
      })
    ).toBeNull()
    expect(
      isValidRequestInsightsSnapshot({
        requests: [
          {
            ...snapshot,
            spanWindowStart: -1,
          },
        ],
      })
    ).toBe(false)
  })

  it('keeps active requests outside the completed request limit', () => {
    const active = {
      ...createRequestInsight(25),
      requestId: 'active',
      completedAt: undefined,
    }
    const completed = Array.from(
      { length: MAX_LIVE_COMPLETED_REQUEST_INSIGHTS + 1 },
      (_, index) => ({
        ...createRequestInsight(25),
        requestId: `completed-${index}`,
        completedAt: index + 1,
      })
    )

    const requests = completed.reduce<RequestInsight[]>(
      (current, request) => updateRequestInsights(current, request)!,
      [active]
    )

    expect(requests).toHaveLength(MAX_LIVE_COMPLETED_REQUEST_INSIGHTS + 1)
    expect(requests[0]).toBe(active)
    expect(
      requests.some((request) => request.requestId === 'completed-0')
    ).toBe(false)
  })

  it('applies the configured limit to live completed requests', () => {
    const key = '__NEXT_REQUEST_INSIGHTS_MAX_REQUESTS'
    const previous = process.env[key]
    process.env[key] = '2'
    try {
      const active = { ...createRequestInsight(25), requestId: 'active' }
      const requests = [1, 2, 3].reduce<RequestInsight[]>(
        (current, id) =>
          updateRequestInsights(current, {
            ...createRequestInsight(25),
            requestId: `completed-${id}`,
            completedAt: id,
            source: 'app-route',
          })!,
        [{ ...active, completedAt: undefined }]
      )
      expect(requests.map(({ requestId }) => requestId)).toEqual([
        'active',
        'completed-2',
        'completed-3',
      ])
    } finally {
      if (previous === undefined) delete process.env[key]
      else process.env[key] = previous
    }
  })

  it('keeps the newest RSC and HTML page requests when trimming updates', () => {
    const page = {
      ...createRequestInsight(25),
      requestId: 'page',
      completedAt: 1,
      spans: [
        {
          category: 'application' as const,
          name: 'page',
          startTime: 1,
          attributes: { 'next.rsc': false },
        },
      ],
    }
    const rsc = {
      ...createRequestInsight(25),
      requestId: 'rsc',
      completedAt: 2,
      spans: [
        {
          category: 'application' as const,
          name: 'rsc',
          startTime: 2,
          attributes: { 'next.rsc': true },
        },
      ],
    }
    const api = Array.from(
      { length: MAX_LIVE_COMPLETED_REQUEST_INSIGHTS },
      (_, index) => ({
        ...createRequestInsight(25),
        requestId: `api-${index}`,
        source: 'app-route' as const,
        completedAt: index + 3,
      })
    )
    const requests = [page, rsc, ...api].reduce<RequestInsight[]>(
      (current, request) => {
        const updated = updateRequestInsights(current, request)
        if (updated === null) {
          throw new Error('Expected a complete request to update the list')
        }
        return updated
      },
      []
    )
    expect(requests).toHaveLength(MAX_LIVE_COMPLETED_REQUEST_INSIGHTS)
    expect(requests.map(({ requestId }) => requestId)).toEqual(
      expect.arrayContaining(['page', 'rsc', 'api-499'])
    )
    expect(requests.some(({ requestId }) => requestId === 'api-0')).toBe(false)
  })
})

describe('getInstantErrorRoute', () => {
  it('returns the route for an in-navigation runtime body error', () => {
    expect(
      getInstantErrorRoute(createRuntimeBodyErrorInNavigation(STATIC_ROUTE))
    ).toBe(STATIC_ROUTE)
  })

  it('returns the route for an in-navigation dynamic body error', () => {
    expect(
      getInstantErrorRoute(
        createDynamicBodyErrorInNavigation(DYNAMIC_ROUTE_TEMPLATE)
      )
    ).toBe(DYNAMIC_ROUTE_TEMPLATE)
  })

  it('returns the route for an in-navigation URL-data prefetch error', () => {
    expect(
      getInstantErrorRoute(
        createLinkBodyErrorInNavigation(DYNAMIC_ROUTE_TEMPLATE)
      )
    ).toBe(DYNAMIC_ROUTE_TEMPLATE)
  })

  it('returns the route for cache stage metadata and viewport Insights', () => {
    expect(
      getInstantErrorRoute(createNavigationMetadataError(STATIC_ROUTE))
    ).toBe(STATIC_ROUTE)
    expect(
      getInstantErrorRoute(createPrefetchViewportError(DYNAMIC_ROUTE_TEMPLATE))
    ).toBe(DYNAMIC_ROUTE_TEMPLATE)
  })

  it('returns the route for the unrendered-segment wrapper', () => {
    const error = createUnrenderedSegmentError(STATIC_ROUTE, [
      'app/example/page.tsx',
    ])
    expect(getInstantErrorRoute(error)).toBe(STATIC_ROUTE)
  })

  it('returns null for SSR-only body errors', () => {
    expect(getInstantErrorRoute(createRuntimeBodyError(STATIC_ROUTE))).toBe(
      null
    )
    expect(getInstantErrorRoute(createDynamicBodyError(STATIC_ROUTE))).toBe(
      null
    )
  })

  it('returns null for unrelated errors', () => {
    expect(getInstantErrorRoute(new Error('regular bug'))).toBe(null)
  })

  it('returns null for non-Error inputs', () => {
    expect(getInstantErrorRoute(null)).toBe(null)
    expect(getInstantErrorRoute(undefined)).toBe(null)
    expect(getInstantErrorRoute('string error')).toBe(null)
  })
})

describe('routeTemplateMatchesPath', () => {
  it('matches identical static routes', () => {
    expect(routeTemplateMatchesPath(STATIC_ROUTE, STATIC_ROUTE)).toBe(true)
  })

  it('does not match different static routes', () => {
    expect(routeTemplateMatchesPath('/foo', '/bar')).toBe(false)
  })

  it('matches a dynamic template against a resolved URL', () => {
    expect(routeTemplateMatchesPath(DYNAMIC_ROUTE_TEMPLATE, '/posts/123')).toBe(
      true
    )
    expect(
      routeTemplateMatchesPath(DYNAMIC_ROUTE_TEMPLATE, '/posts/hello-world')
    ).toBe(true)
  })

  it('does not match a dynamic template against a sibling route', () => {
    expect(routeTemplateMatchesPath(DYNAMIC_ROUTE_TEMPLATE, '/users/123')).toBe(
      false
    )
  })

  it('does not match a dynamic template against deeper path segments', () => {
    expect(
      routeTemplateMatchesPath(DYNAMIC_ROUTE_TEMPLATE, '/posts/2026/05/16')
    ).toBe(false)
  })

  it('matches a catch-all template against multiple resolved segments', () => {
    expect(
      routeTemplateMatchesPath(
        CATCH_ALL_ROUTE_TEMPLATE,
        '/docs/getting-started'
      )
    ).toBe(true)
    expect(
      routeTemplateMatchesPath(
        CATCH_ALL_ROUTE_TEMPLATE,
        '/docs/app/api-reference/functions/cookies'
      )
    ).toBe(true)
  })
})
