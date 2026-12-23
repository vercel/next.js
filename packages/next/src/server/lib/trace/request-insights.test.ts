import {
  clearRequestInsightsForTest,
  completeRequestInsight,
  getRequestInsightForDebugRequest,
  getRequestInsightsSnapshot,
  getRequestInsightsWindowSnapshot,
  recordRequestInsightFetch,
  recordRequestInsightMatchedRoute,
  registerRequestInsightsExporter,
  recordRequestInsightSource,
  startRequestInsight,
  subscribeRequestInsights,
} from './request-insights'
import { importRequestInsightSpans } from './import-request-insight-spans'
import {
  recordSpan as recordStoreSpan,
  recordSpans as recordStoreSpans,
  type SpanStoreRecord,
} from './span-store'
import {
  resolveRequestInsightsIdentity,
  runWithRequestInsightsIdentity,
} from './request-insights-identity'
import {
  MAX_LIVE_COMPLETED_REQUEST_INSIGHTS,
  type RequestInsight,
  type RequestInsightWindowDelta,
} from '../../../shared/lib/request-insights'
import {
  applyRequestInsightsUpdate,
  createRequestInsightWindowDeltas,
  type LiveRequestInsight,
} from '../../../shared/lib/request-insights-live'

function applyWindowUpdate(
  requests: LiveRequestInsight[],
  delta: RequestInsightWindowDelta
) {
  const result = applyRequestInsightsUpdate(requests, 'window', delta)
  if (result.kind === 'gap')
    throw new Error('Unexpected gap in Request Insights journal')
  return result.kind === 'applied' ? result.requests : requests
}

function recordSpan(span: Omit<SpanStoreRecord, 'timestamp' | 'category'>) {
  recordStoreSpan({ category: 'application', ...span })
}

const originalRequestInsights = process.env.__NEXT_REQUEST_INSIGHTS
const originalDevServer = process.env.__NEXT_DEV_SERVER

function restoreEnv(name: string, value: string | undefined) {
  if (value === undefined) {
    delete process.env[name]
  } else {
    process.env[name] = value
  }
}

describe('request insights', () => {
  beforeEach(() => {
    process.env.__NEXT_DEV_SERVER = '1'
    process.env.__NEXT_REQUEST_INSIGHTS = 'true'
    registerRequestInsightsExporter()
  })

  afterEach(() => {
    restoreEnv('__NEXT_REQUEST_INSIGHTS', originalRequestInsights)
    restoreEnv('__NEXT_DEV_SERVER', originalDevServer)
    clearRequestInsightsForTest()
  })

  it.each(['before', 'after'])(
    'prefers the router match when recorded %s a fallback span',
    (order) => {
      const requestId = 'rewritten-request'
      const route = '/legacy/[slug]'
      const url = '/catalog/missing'
      const updates: RequestInsightWindowDelta[] = []
      let liveRequests: RequestInsight[] = []
      const cursor = { spanOffset: 0, fetchOffset: 0 }
      const unsubscribe = subscribeRequestInsights(
        (insight, spanWindowStart) => {
          for (const delta of createRequestInsightWindowDeltas(
            insight,
            spanWindowStart,
            cursor
          )) {
            updates.push(delta)
            liveRequests = applyWindowUpdate(liveRequests, delta)
          }
        }
      )

      try {
        startRequestInsight({ requestId })
        if (order === 'before') {
          recordRequestInsightMatchedRoute(requestId, route)
          expect(getRequestInsightsSnapshot().requests).toEqual([])
          expect(updates).toEqual([])
        }

        recordSpan({
          name: 'render fallback',
          requestId,
          route: '/_not-found',
          url,
        })
        if (order === 'after') {
          expect(updates[0].route).toBe('/_not-found')
          recordRequestInsightMatchedRoute(requestId, route)
          expect(updates[1]).toMatchObject({
            requestId,
            route,
            url,
            spanOffset: 1,
            spans: [],
          })
          expect(liveRequests[0].route).toBe(route)
        } else {
          expect(updates[0].route).toBe(route)
        }

        recordSpan({
          name: 'another fallback span',
          requestId,
          route: '/_not-found',
        })
        expect(updates.at(-1)?.route).toBe(route)
        expect(getRequestInsightsSnapshot().requests).toEqual([
          expect.objectContaining({ requestId, route, url }),
        ])
      } finally {
        unsubscribe()
      }
    }
  )

  it('ignores route selection after the request ends without a row', () => {
    const requestId = 'untraced-request'
    startRequestInsight({ requestId })
    completeRequestInsight({ requestId })
    recordRequestInsightMatchedRoute(requestId, '/legacy/[slug]')
    recordSpan({ name: 'late fallback span', requestId, route: '/_not-found' })
    expect(getRequestInsightsSnapshot().requests).toEqual([])
  })

  it('does not apply a router match to an Instant Insights render', () => {
    const requestId = 'validation'
    const parentRequestId = 'rewritten-request'
    startRequestInsight({ requestId, parentRequestId, route: '/validation' })
    recordRequestInsightMatchedRoute(requestId, '/legacy/[slug]')
    recordSpan({ name: 'validation span', requestId })
    expect(getRequestInsightsSnapshot().requests).toEqual([
      expect.objectContaining({
        kind: 'instant-insights',
        requestId,
        parentRequestId,
        route: '/validation',
      }),
    ])
  })

  it('derives request history from local span records', () => {
    startRequestInsight({ requestId: 'req_1' })

    recordSpan({
      name: 'render route (app) /products/[id]',
      startTime: 100,
      durationMs: 50,
      status: 'ok',
      traceId: 'trace_1',
      spanId: 'span_1',
      requestId: 'req_1',
      htmlRequestId: 'html_1',
      route: '/products/[id]',
      attributes: {
        'next.span_category': 'nextjs',
        'next.span_type': 'AppRender.getBodyResult',
      },
      events: [
        {
          name: 'metadata ready',
          timestamp: 130,
        },
      ],
      links: [
        {
          traceId: 'linked_trace',
          spanId: 'linked_span',
        },
      ],
    })

    recordSpan({
      name: 'fetch GET https://example.vercel.sh/',
      startTime: 120,
      durationMs: 25,
      status: 'ok',
      requestId: 'req_1',
      htmlRequestId: 'html_1',
      route: '/products/[id]',
      attributes: {
        'next.span_category': 'application',
        'next.span_type': 'AppRender.fetch',
        'http.url': 'https://example.vercel.sh/',
        'http.method': 'GET',
        'http.status_code': 200,
        'next.fetch.idx': 1,
        'next.fetch.cache_status': 'skip',
        'next.fetch.cache_reason': 'cache: no-store',
      },
    })

    expect(getRequestInsightsSnapshot()).toEqual({
      requests: [
        expect.objectContaining({
          requestId: 'req_1',
          htmlRequestId: 'html_1',
          route: '/products/[id]',
          durationMs: 50,
          status: 'ok',
          spans: expect.arrayContaining([
            expect.objectContaining({
              name: 'fetch GET https://example.vercel.sh/',
              attributes: expect.objectContaining({
                'next.span_category': 'application',
              }),
            }),
            expect.objectContaining({
              traceId: 'trace_1',
              spanId: 'span_1',
              attributes: expect.objectContaining({
                'next.span_category': 'nextjs',
              }),
              events: [
                {
                  name: 'metadata ready',
                  timestamp: 130,
                },
              ],
              links: [
                {
                  traceId: 'linked_trace',
                  spanId: 'linked_span',
                },
              ],
            }),
          ]),
          fetches: [
            {
              url: 'https://example.vercel.sh/',
              method: 'GET',
              statusCode: 200,
              startTime: 120,
              durationMs: 25,
              cacheStatus: 'skip',
              cacheReason: 'cache: no-store',
              index: 1,
            },
          ],
        }),
      ],
    })
  })

  it('notifies subscribers when a request insight changes', () => {
    startRequestInsight({ requestId: 'req_2' })
    const listener = jest.fn()
    const unsubscribe = subscribeRequestInsights(listener)

    recordSpan({
      name: 'render route (app) /dashboard',
      requestId: 'req_2',
      htmlRequestId: 'html_2',
      route: '/dashboard',
    })

    expect(listener).toHaveBeenCalledWith(
      expect.objectContaining({
        requestId: 'req_2',
        htmlRequestId: 'html_2',
        route: '/dashboard',
      }),
      0
    )

    unsubscribe()
  })

  it('imports a worker span batch with the main-thread identity', () => {
    startRequestInsight({
      requestId: 'instant_1',
      parentRequestId: 'req_1',
    })
    const listener = jest.fn()
    const unsubscribe = subscribeRequestInsights(listener)

    importRequestInsightSpans(
      {
        requestId: 'instant_1',
        htmlRequestId: 'html_1',
        url: '/dashboard',
      },
      { traceId: 'main-trace', spanId: 'main-parent' },
      {
        spans: [
          {
            name: 'worker root',
            category: 'application',
            timestamp: 1,
            traceId: 'worker-trace',
            spanId: 'worker-root',
            url: '/worker-only-url',
          },
          {
            name: 'worker child',
            category: 'application',
            timestamp: 2,
            traceId: 'worker-trace',
            spanId: 'worker-child',
            parentSpanId: 'worker-root',
            links: [
              { traceId: 'worker-trace', spanId: 'worker-root' },
              { traceId: 'external-trace', spanId: 'external-span' },
            ],
          },
          {
            name: 'worker orphan',
            category: 'application',
            timestamp: 3,
            traceId: 'worker-trace',
            spanId: 'worker-orphan',
            parentSpanId: 'dropped-parent',
          },
        ],
        droppedSpanCount: 1,
      }
    )

    expect(listener).toHaveBeenCalledTimes(1)
    const [request] = getRequestInsightsSnapshot().requests
    const workerRoot = request.spans.find(
      (span) => span.name === 'worker root'
    )!
    const workerChild = request.spans.find(
      (span) => span.name === 'worker child'
    )!
    const workerOrphan = request.spans.find(
      (span) => span.name === 'worker orphan'
    )!

    expect(request).toEqual(
      expect.objectContaining({
        requestId: 'instant_1',
        parentRequestId: 'req_1',
        kind: 'instant-insights',
        htmlRequestId: 'html_1',
        url: '/dashboard',
      })
    )
    expect(workerRoot).toEqual(
      expect.objectContaining({
        traceId: 'main-trace',
        parentSpanId: 'main-parent',
      })
    )
    expect(workerRoot.spanId).not.toBe('worker-root')
    expect(workerChild).toEqual(
      expect.objectContaining({
        traceId: 'main-trace',
        parentSpanId: workerRoot.spanId,
        links: [
          { traceId: 'main-trace', spanId: workerRoot.spanId },
          { traceId: 'external-trace', spanId: 'external-span' },
        ],
      })
    )
    expect(workerOrphan).toEqual(
      expect.objectContaining({
        traceId: 'main-trace',
        parentSpanId: 'main-parent',
      })
    )

    unsubscribe()
  })

  it('uses the HTTP request span as the end-to-end request timing', () => {
    startRequestInsight({ requestId: 'req_timing' })

    recordSpan({
      name: 'render route (app) /dashboard',
      requestId: 'req_timing',
      startTime: 100,
      durationMs: 60,
    })
    recordSpan({
      name: 'GET /dashboard',
      requestId: 'req_timing',
      startTime: 100,
      durationMs: 50,
      attributes: {
        'next.span_type': 'BaseServer.handleRequest',
      },
    })
    recordRequestInsightFetch(
      { requestId: 'req_timing' },
      { url: 'https://example.com/late', startTime: 145, durationMs: 20 }
    )

    expect(getRequestInsightsSnapshot().requests[0]).toEqual(
      expect.objectContaining({
        startTime: 100,
        durationMs: 50,
      })
    )
  })

  it('keeps a cold compile before the request span in request timing', () => {
    process.env.__NEXT_DEV_SERVER = 'true'
    startRequestInsight({ requestId: 'req_cold_compile' })

    recordSpan({
      name: 'compile-path',
      requestId: 'req_cold_compile',
      startTime: 100,
      durationMs: 40,
      attributes: { 'next.span_type': 'compile-path' },
    })
    recordSpan({
      name: 'GET /dashboard',
      requestId: 'req_cold_compile',
      startTime: 140,
      durationMs: 30,
      attributes: { 'next.span_type': 'BaseServer.handleRequest' },
    })

    expect(getRequestInsightsSnapshot().requests[0]).toEqual(
      expect.objectContaining({ startTime: 100, durationMs: 70 })
    )
  })

  it('includes an earlier router handoff recorded after the request span', () => {
    const requestId = 'req_router_handoff'
    startRequestInsight({ requestId })

    recordSpan({
      name: 'GET /dashboard',
      requestId,
      startTime: 140,
      durationMs: 30,
      attributes: { 'next.span_type': 'BaseServer.handleRequest' },
    })
    recordSpan({
      name: 'route to render',
      requestId,
      startTime: 100,
      durationMs: 90,
      attributes: { 'next.span_type': 'Router.invokeRender' },
    })

    // Include the handoff's start, but keep the HTTP request span's end.
    expect(getRequestInsightsSnapshot().requests[0]).toMatchObject({
      startTime: 100,
      durationMs: 70,
    })
  })

  it.each([false, true])(
    'includes both Proxy and page passes in request timing (reverse delivery: %s)',
    (reverse) => {
      startRequestInsight({ requestId: 'req_proxy_timing' })

      const passes = [
        { startTime: 1000, durationMs: 50 },
        { startTime: 1050, durationMs: 10 },
      ]
      for (const timing of reverse ? passes.reverse() : passes) {
        recordSpan({
          name: 'GET /dashboard',
          requestId: 'req_proxy_timing',
          ...timing,
          attributes: { 'next.span_type': 'BaseServer.handleRequest' },
        })
      }

      expect(getRequestInsightsSnapshot().requests[0]).toEqual(
        expect.objectContaining({ startTime: 1000, durationMs: 60 })
      )
    }
  )

  it('waits for explicit outer completion after middleware and final routing', () => {
    startRequestInsight({ requestId: 'middleware-route' })

    recordSpan({
      name: 'middleware request',
      requestId: 'middleware-route',
      startTime: 1,
      durationMs: 2,
      attributes: {
        'next.span_type': 'BaseServer.handleRequest',
      },
    })
    expect(getRequestInsightsSnapshot().requests[0].completedAt).toBeUndefined()

    recordSpan({
      name: 'final route handler',
      requestId: 'middleware-route',
      startTime: 3,
      durationMs: 4,
    })
    completeRequestInsight({ requestId: 'middleware-route' })
    completeRequestInsight({ requestId: 'middleware-route' })

    expect(getRequestInsightsSnapshot().requests[0]).toEqual(
      expect.objectContaining({
        completedAt: expect.any(Number),
        spans: [
          expect.objectContaining({ name: 'middleware request' }),
          expect.objectContaining({ name: 'final route handler' }),
        ],
      })
    )
  })

  it('keeps active requests until they finish before applying the completed request limit', () => {
    startRequestInsight({ requestId: 'long-running' })

    recordSpan({
      name: 'long-running work',
      requestId: 'long-running',
      startTime: 1,
      durationMs: 1,
    })

    for (let index = 0; index < 501; index++) {
      startRequestInsight({ requestId: `completed-${index}` })
      recordSpan({
        name: `GET /completed/${index}`,
        requestId: `completed-${index}`,
        startTime: index + 10,
        durationMs: 1,
        attributes: {
          'next.span_type': 'BaseServer.handleRequest',
        },
      })
      completeRequestInsight({ requestId: `completed-${index}` })
    }

    expect(
      getRequestInsightsSnapshot()
        .requests.find((request) => request.requestId === 'long-running')
        ?.spans.map((span) => span.name)
    ).toEqual(['long-running work'])

    recordSpan({
      name: 'GET /long-running',
      requestId: 'long-running',
      startTime: 1,
      durationMs: 200,
      attributes: {
        'next.span_type': 'BaseServer.handleRequest',
      },
    })
    completeRequestInsight({ requestId: 'long-running' })

    const snapshot = getRequestInsightsSnapshot()
    expect(snapshot.requests).toHaveLength(500)
    expect(
      snapshot.requests
        .find((request) => request.requestId === 'long-running')
        ?.spans.map((span) => span.name)
    ).toEqual(['long-running work', 'GET /long-running'])
  })

  it('retains the latest RSC and HTML page requests within the completed limit', () => {
    for (const [requestId, isRsc] of [
      ['page', false],
      ['rsc', true],
    ] as const) {
      startRequestInsight({ requestId })
      recordSpan({
        name: requestId,
        requestId,
        startTime: 1,
        durationMs: 1,
        attributes: {
          'next.span_type': 'BaseServer.handleRequest',
          'next.rsc': isRsc,
        },
      })
      completeRequestInsight({ requestId })
    }

    for (let index = 0; index < MAX_LIVE_COMPLETED_REQUEST_INSIGHTS; index++) {
      const requestId = `api-${index}`
      startRequestInsight({ requestId })
      recordSpan({
        name: requestId,
        requestId,
        startTime: index + 2,
        durationMs: 1,
      })
      completeRequestInsight({ requestId })
    }

    const requests = getRequestInsightsSnapshot().requests
    expect(requests).toHaveLength(MAX_LIVE_COMPLETED_REQUEST_INSIGHTS)
    expect(requests.map(({ requestId }) => requestId)).toEqual(
      expect.arrayContaining(['page', 'rsc', 'api-499'])
    )
    expect(requests.some(({ requestId }) => requestId === 'api-0')).toBe(false)
  })

  it('applies a configured completed limit without evicting the latest page requests', () => {
    const originalMaxRequests = process.env.__NEXT_REQUEST_INSIGHTS_MAX_REQUESTS
    process.env.__NEXT_REQUEST_INSIGHTS_MAX_REQUESTS = '1'
    try {
      for (const [requestId, isRsc] of [
        ['page', false],
        ['rsc', true],
        ['api', undefined],
      ] as const) {
        startRequestInsight({ requestId })
        recordSpan({
          name: requestId,
          requestId,
          startTime: 1,
          durationMs: 1,
          attributes:
            isRsc === undefined
              ? undefined
              : {
                  'next.span_type': 'BaseServer.handleRequest',
                  'next.rsc': isRsc,
                },
        })
        completeRequestInsight({ requestId })
      }

      expect(
        getRequestInsightsSnapshot().requests.map(({ requestId }) => requestId)
      ).toEqual(['page', 'rsc'])
    } finally {
      restoreEnv('__NEXT_REQUEST_INSIGHTS_MAX_REQUESTS', originalMaxRequests)
    }
  })

  it('closes an untraced request without reopening it when its identity is reused', () => {
    const identity = resolveRequestInsightsIdentity({
      previousIdentity: undefined,
      requestIdHeader: undefined,
      htmlRequestIdHeader: undefined,
      url: '/',
      createRequestId: () => 'untraced',
    })
    expect(getRequestInsightsSnapshot().requests).toEqual([])
    expect(
      getRequestInsightForDebugRequest('untraced', 'untraced')
    ).toBeDefined()
    completeRequestInsight(identity)
    expect(
      getRequestInsightForDebugRequest('untraced', 'untraced')
    ).toBeUndefined()

    expect(
      resolveRequestInsightsIdentity({
        previousIdentity: identity,
        requestIdHeader: undefined,
        htmlRequestIdHeader: undefined,
        url: '/',
        createRequestId: () => 'unused',
      })
    ).toBe(identity)
    runWithRequestInsightsIdentity(identity, () => {
      recordSpan({ name: 'late span', requestId: identity.requestId })
      recordRequestInsightFetch(identity, { url: 'https://example.com/data' })
    })
    expect(getRequestInsightsSnapshot().requests).toEqual([])
  })

  it.each(['request', 'instant-insights'] as const)(
    'keeps an active %s eligible for its first span across completed request eviction',
    (kind) => {
      startRequestInsight({
        requestId: 'waiting',
        parentRequestId: kind === 'instant-insights' ? 'parent' : undefined,
      })
      expect(getRequestInsightsSnapshot().requests).toEqual([])
      for (let i = 0; i <= MAX_LIVE_COMPLETED_REQUEST_INSIGHTS; i++) {
        const identity = { requestId: `completed-${i}` }
        startRequestInsight(identity)
        recordSpan({ name: 'GET /', requestId: identity.requestId })
        completeRequestInsight(identity)
      }

      recordSpan({
        name: 'first span',
        requestId: 'waiting',
      })
      expect(getRequestInsightsSnapshot().requests).toHaveLength(
        MAX_LIVE_COMPLETED_REQUEST_INSIGHTS + 1
      )
      expect(getRequestInsightsSnapshot().requests.at(-1)).toMatchObject({
        requestId: 'waiting',
        kind,
        spans: [{ name: 'first span' }],
      })
    }
  )

  it('does not restart a completed Instant Insights lifetime on a repeated start', () => {
    const identity = {
      requestId: 'instant',
      parentRequestId: 'parent',
    }
    const span = {
      name: 'Instant Insights',
      requestId: identity.requestId,
      durationMs: 1,
      attributes: { 'next.span_type': 'AppRender.instantInsights' },
    }
    startRequestInsight(identity)
    recordSpan(span)
    startRequestInsight(identity)
    recordSpan(span)

    for (let i = 0; i <= MAX_LIVE_COMPLETED_REQUEST_INSIGHTS; i++) {
      const completed = { requestId: `completed-${i}` }
      startRequestInsight(completed)
      recordSpan({ name: 'GET /', requestId: completed.requestId })
      completeRequestInsight(completed)
    }
    recordSpan({
      name: 'late Instant work',
      requestId: identity.requestId,
    })
    expect(
      getRequestInsightsSnapshot().requests.some(
        (request) => request.requestId === identity.requestId
      )
    ).toBe(false)
  })

  it.each(['disabled', 'production'])(
    'does not register new identities when recording is %s',
    (mode) => {
      if (mode === 'disabled') {
        process.env.__NEXT_REQUEST_INSIGHTS = 'false'
      } else {
        delete process.env.__NEXT_DEV_SERVER
      }
      const identity = resolveRequestInsightsIdentity({
        previousIdentity: undefined,
        requestIdHeader: undefined,
        htmlRequestIdHeader: undefined,
        url: '/',
        createRequestId: () => 'not-recorded',
      })
      startRequestInsight({
        requestId: 'not-recorded-instant',
        parentRequestId: identity.requestId,
      })

      process.env.__NEXT_DEV_SERVER = 'true'
      process.env.__NEXT_REQUEST_INSIGHTS = 'true'
      recordSpan({ name: 'request span', requestId: identity.requestId })
      recordSpan({
        name: 'Instant span',
        requestId: 'not-recorded-instant',
      })
      expect(getRequestInsightsSnapshot().requests).toEqual([])
    }
  )

  it('classifies framework request sources without letting the root span erase a specific source', () => {
    startRequestInsight({ requestId: 'req_source' })

    recordSpan({
      name: 'run app route',
      requestId: 'req_source',
      attributes: {
        'next.span_type': 'AppRouteRouteHandlers.runHandler',
      },
    })
    recordSpan({
      name: 'GET /api/items',
      requestId: 'req_source',
      attributes: {
        'next.span_type': 'BaseServer.handleRequest',
      },
    })

    expect(getRequestInsightsSnapshot().requests[0]).toEqual(
      expect.objectContaining({ source: 'app-route' })
    )
  })

  it('does not classify an Instant Insights render by the spans it renders', () => {
    startRequestInsight({ requestId: 'instant_source', parentRequestId: 'req' })

    recordSpan({
      name: 'render route',
      requestId: 'instant_source',
      attributes: {
        'next.span_type': 'AppRouteRouteHandlers.runHandler',
      },
    })

    expect(getRequestInsightsSnapshot().requests[0].source).toBeUndefined()
  })

  it.each([
    ['Node.runHandler', 'pages-api'],
    ['NextNodeServer.imageOptimizer', 'image'],
    ['Middleware.execute', 'proxy'],
  ] as const)('classifies %s spans as %s requests', (spanType, source) => {
    startRequestInsight({ requestId: `req_${source}` })

    recordSpan({
      name: spanType,
      requestId: `req_${source}`,
      attributes: {
        'next.span_type': spanType,
      },
    })

    expect(getRequestInsightsSnapshot().requests[0]).toEqual(
      expect.objectContaining({ source })
    )
  })

  it('records an authoritative static asset source after tracing starts', () => {
    const identity = {
      requestId: 'req_asset',
    }
    startRequestInsight(identity)

    recordSpan({
      name: 'GET /asset.svg',
      requestId: identity.requestId,
      attributes: {
        'next.span_type': 'BaseServer.handleRequest',
      },
    })
    recordRequestInsightSource(identity, 'asset')

    expect(identity).toEqual({ requestId: 'req_asset' })
    expect(getRequestInsightsSnapshot().requests[0]).toEqual(
      expect.objectContaining({ source: 'asset' })
    )
  })

  it('does not create a request only because a source was recorded', () => {
    startRequestInsight({ requestId: 'untraced-asset' })
    recordRequestInsightSource({ requestId: 'untraced-asset' }, 'asset')

    expect(getRequestInsightsSnapshot().requests).toEqual([])
  })

  it('does not classify the middleware pass as a page before an App Route runs', () => {
    const identity = {
      requestId: 'middleware-app-route',
      source: 'proxy' as const,
    }
    startRequestInsight(identity)

    recordSpan({
      name: 'proxy POST /api/stream',
      requestId: identity.requestId,
      requestInsightSource: identity.source,
      startTime: 1,
      attributes: {
        'next.span_type': 'Middleware.execute',
      },
    })
    recordSpan({
      name: 'POST /api/stream',
      requestId: identity.requestId,
      requestInsightSource: identity.source,
      startTime: 2,
      attributes: {
        'next.span_type': 'BaseServer.handleRequest',
      },
    })

    expect(getRequestInsightsSnapshot().requests).toEqual([
      expect.objectContaining({
        requestId: identity.requestId,
        source: 'proxy',
      }),
    ])

    recordRequestInsightSource(identity, 'app-route')
    recordSpan({
      name: 'execute route handler',
      requestId: identity.requestId,
      startTime: 3,
      attributes: {
        'next.span_type': 'AppRouteRouteHandlers.runHandler',
      },
    })

    const requests = getRequestInsightsSnapshot().requests
    expect(requests).toHaveLength(1)
    expect(requests[0]).toEqual(
      expect.objectContaining({
        requestId: identity.requestId,
        source: 'app-route',
      })
    )
    expect(
      requests[0].spans.map((span) => span.attributes?.['next.span_type'])
    ).toEqual([
      'Middleware.execute',
      'BaseServer.handleRequest',
      'AppRouteRouteHandlers.runHandler',
    ])
  })

  it('classifies the route pass as a page after middleware completes', () => {
    const identity = {
      requestId: 'middleware-page',
      source: 'proxy' as 'proxy' | undefined,
    }
    startRequestInsight(identity)

    recordSpan({
      name: 'proxy GET /products',
      requestId: identity.requestId,
      requestInsightSource: identity.source,
      startTime: 1,
      attributes: {
        'next.span_type': 'Middleware.execute',
      },
    })
    recordSpan({
      name: 'GET /products',
      requestId: identity.requestId,
      requestInsightSource: identity.source,
      startTime: 2,
      attributes: {
        'next.span_type': 'BaseServer.handleRequest',
      },
    })
    const pageIdentity = { ...identity, source: undefined }
    recordSpan({
      name: 'GET /products',
      requestId: pageIdentity.requestId,
      requestInsightSource: pageIdentity.source,
      startTime: 3,
      attributes: {
        'next.span_type': 'BaseServer.handleRequest',
      },
    })

    expect(getRequestInsightsSnapshot().requests).toEqual([
      expect.objectContaining({
        requestId: identity.requestId,
        source: 'page',
      }),
    ])
  })

  it('does not treat aggregate client component loading as a trace span', () => {
    startRequestInsight({ requestId: 'req_client_loading' })

    recordSpan({
      name: 'NextNodeServer.clientComponentLoading',
      requestId: 'req_client_loading',
      startTime: 100,
      durationMs: 50,
      attributes: {
        'next.span_type': 'NextNodeServer.clientComponentLoading',
      },
    })

    expect(getRequestInsightsSnapshot().requests).toEqual([])
  })

  it('records request fetch metrics when the OTel fetch span does not complete locally', () => {
    startRequestInsight({ requestId: 'req_3' })
    recordRequestInsightFetch(
      {
        requestId: 'req_3',
        htmlRequestId: 'html_3',
        route: '/reports',
      },
      {
        url: 'https://example.vercel.sh/api',
        method: 'GET',
        statusCode: 200,
        startTime: 200,
        durationMs: 75,
        cacheStatus: 'miss',
        index: 1,
      }
    )

    expect(getRequestInsightsSnapshot()).toEqual({
      requests: [
        expect.objectContaining({
          requestId: 'req_3',
          htmlRequestId: 'html_3',
          route: '/reports',
          durationMs: 75,
          fetches: [
            expect.objectContaining({
              url: 'https://example.vercel.sh/api',
              startTime: 200,
              durationMs: 75,
              cacheStatus: 'miss',
            }),
          ],
        }),
      ],
    })
  })

  it('redacts sensitive request insight payload fields', () => {
    startRequestInsight({ requestId: 'req_4' })

    const secret = 'Q2_SECRET_SENTINEL'
    recordSpan({
      name: `fetch GET https://example.vercel.sh/api?token=${secret}`,
      startTime: 100,
      durationMs: 10,
      requestId: 'req_4',
      route: '/account',
      attributes: {
        'next.span_type': 'AppRender.fetch',
        'http.url': `https://user:pass@example.vercel.sh/api?access_token=${secret}&delay=1&signature=sig`,
        'http.method': 'GET',
        'next.span_name': `fetch GET https://user:pass@example.vercel.sh/api?access_token=${secret}`,
        'custom.secret': 'should not be exposed',
      },
      events: [
        {
          name: 'fetch start',
          timestamp: 100,
          attributes: {
            'next.span_type': 'AppRender.fetch',
            'custom.secret': 'should not be exposed',
          },
        },
      ],
      links: [
        {
          traceId: 'linked_trace',
          spanId: 'linked_span',
          attributes: {
            'custom.secret': 'should not be exposed',
          },
        },
      ],
    })

    recordRequestInsightFetch(
      {
        requestId: 'req_4',
        route: '/account',
      },
      {
        url: 'https://example.vercel.sh/api?token=abc&keep=1',
        startTime: 120,
        durationMs: 5,
      }
    )

    expect(getRequestInsightsSnapshot().requests[0]).toEqual(
      expect.objectContaining({
        spans: [
          expect.objectContaining({
            name: 'fetch GET https://example.vercel.sh/api?query=redacted',
            attributes: {
              'next.span_type': 'AppRender.fetch',
              'http.url': 'https://example.vercel.sh/api?query=redacted',
              'http.method': 'GET',
              'next.span_name':
                'fetch GET https://example.vercel.sh/api?query=redacted',
            },
            events: [
              {
                name: 'fetch start',
                timestamp: 100,
                attributes: {
                  'next.span_type': 'AppRender.fetch',
                },
              },
            ],
            links: [
              {
                traceId: 'linked_trace',
                spanId: 'linked_span',
                attributes: undefined,
              },
            ],
          }),
        ],
        fetches: [
          expect.objectContaining({
            url: 'https://example.vercel.sh/api?query=redacted',
          }),
          expect.objectContaining({
            url: 'https://example.vercel.sh/api?query=redacted',
          }),
        ],
      })
    )
    expect(JSON.stringify(getRequestInsightsSnapshot())).not.toContain(secret)
  })

  it('drops URL credentials and query strings from OpenTelemetry spans', () => {
    process.env.__NEXT_DEV_SERVER = 'true'
    startRequestInsight({ requestId: 'req_otel_urls' })
    const url = 'https://user:pass@api.example.com/v1?api_key=secret'

    recordStoreSpan({
      category: 'opentelemetry',
      name: `fetch GET ${url}`,
      requestId: 'req_otel_urls',
      startTime: 100,
      durationMs: 5,
      attributes: {
        'url.full': url,
        'url.query': 'api_key=secret',
        'http.target': '/v1?api_key=secret',
        'db.statement': 'SELECT * FROM users WHERE id = ?',
      },
      events: [
        {
          name: `request ${url}`,
          timestamp: 101,
          attributes: { 'url.full': url, 'url.query': 'api_key=secret' },
        },
      ],
      links: [
        {
          traceId: 'linked_trace',
          spanId: 'linked_span',
          attributes: { 'http.target': '/v1?api_key=secret', urls: [url] },
        },
      ],
      error: { type: 'FetchError', message: `failed ${url}` },
    })

    const snapshot = getRequestInsightsSnapshot()
    expect(snapshot.requests[0].spans[0]).toMatchObject({
      name: 'fetch GET https://api.example.com/v1?query=redacted',
      attributes: {
        'url.full': 'https://api.example.com/v1?query=redacted',
        'url.query': 'redacted',
        'http.target': '/v1?query=redacted',
        'db.statement': 'SELECT * FROM users WHERE id = ?',
      },
      events: [
        {
          name: 'request https://api.example.com/v1?query=redacted',
          attributes: {
            'url.full': 'https://api.example.com/v1?query=redacted',
            'url.query': 'redacted',
          },
        },
      ],
      links: [
        {
          attributes: {
            'http.target': '/v1?query=redacted',
            urls: ['https://api.example.com/v1?query=redacted'],
          },
        },
      ],
      error: {
        type: 'FetchError',
        message: 'failed https://api.example.com/v1?query=redacted',
      },
    })
    expect(JSON.stringify(snapshot)).not.toContain('api_key=secret')
    expect(JSON.stringify(snapshot)).not.toContain('user:pass')
  })

  it('caps spans and fetches per request, keeping parents and the request span', () => {
    startRequestInsight({ requestId: 'busy' })
    let requests: RequestInsight[] = []
    const cursor = { spanOffset: 0, fetchOffset: 0 }
    let sentRows = 0
    const unsubscribe = subscribeRequestInsights((insight, start) => {
      for (const delta of createRequestInsightWindowDeltas(
        insight,
        start,
        cursor
      )) {
        expect(delta.reset).toBeUndefined()
        sentRows += delta.spans.length + delta.fetches.length
        requests = applyWindowUpdate(requests, delta)
      }
    })
    const updates = 2005
    for (let index = 0; index < updates; index++) {
      recordSpan({ name: `work ${index}`, requestId: 'busy' })
      recordRequestInsightFetch(
        { requestId: 'busy' },
        { url: `https://example.com/${index}`, startTime: index }
      )
    }
    recordSpan({
      name: 'GET /busy',
      requestId: 'busy',
      durationMs: 1,
      requestInsightRoot: true,
      attributes: { 'next.span_type': 'BaseServer.handleRequest' },
    })
    completeRequestInsight({ requestId: 'busy' })
    recordSpan({ name: 'late', requestId: 'busy' })

    const [request] = getRequestInsightsSnapshot().requests
    expect(request.spans).toHaveLength(2000)
    expect(request.spans[0].name).toBe('work 6')
    expect(request.spans.at(-1)?.name).toBe('GET /busy')
    expect(request.omittedSpans).toBe(7)
    expect(request.fetches).toHaveLength(1000)
    expect(request.omittedFetches).toBe(1005)
    unsubscribe()
    // Allow batching and overlap, but don't resend the window at rollover.
    expect(sentRows).toBeLessThanOrEqual(2 * updates + 1)
    expect(requests[0]).toEqual({ ...request, spanWindowStart: 6 })
    expect(request).not.toHaveProperty('spanWindowStart')
  })

  it('resets a sender behind the retained window and continues after reconnect', () => {
    const requestId = 'batched'
    startRequestInsight({ requestId })
    let requests: RequestInsight[] = []
    const cursor = { spanOffset: 0, fetchOffset: 0 }
    let resets = 0
    const unsubscribe = subscribeRequestInsights((insight, start) => {
      for (const delta of createRequestInsightWindowDeltas(
        insight,
        start,
        cursor
      )) {
        expect(delta.spans.length + delta.fetches.length).toBeLessThanOrEqual(
          128
        )
        if (delta.reset) resets++
        requests = applyWindowUpdate(requests, delta)
      }
    })
    recordSpan({ name: 'first', requestId })
    recordRequestInsightFetch(
      { requestId },
      { url: 'https://example.com/data' }
    )
    recordStoreSpans(
      Array.from({ length: 2002 }, (_, index) => ({
        timestamp: index,
        category: 'application' as const,
        name: `batched ${index}`,
        requestId,
      }))
    )
    expect(resets).toBe(1)
    expect(requests).toEqual(getRequestInsightsWindowSnapshot().requests)

    // A reconnect starts with the authoritative window rather than the
    // earlier client's position. Simulate the independent wire copy.
    requests = structuredClone(getRequestInsightsWindowSnapshot().requests)
    recordSpan({
      name: 'root',
      requestId,
      durationMs: 1,
      requestInsightRoot: true,
    })
    unsubscribe()
    expect(requests).toEqual(getRequestInsightsWindowSnapshot().requests)
    expect(requests[0].spans.at(-1)?.name).toBe('root')
    expect(resets).toBe(1)
  })

  it('only exposes bounded URLs without query payloads', () => {
    const cases = [
      {
        requestId: 'relative',
        input: '/products/blue?sort=price#details',
        expected: '/products/blue?query=redacted',
      },
      {
        requestId: 'protocol-relative',
        input: '//example.com/items?cursor=secret',
        expected: '//example.com/items?query=redacted',
      },
      {
        requestId: 'absolute',
        input: 'https://user:password@example.com/items?visible=value#details',
        expected: 'https://example.com/items?query=redacted',
      },
      {
        requestId: 'opaque',
        input: 'data:text/plain,secret',
        expected: 'data:redacted',
      },
      {
        requestId: 'untrusted-relative',
        input: 'items?token=secret',
        expected: undefined,
      },
    ] as const

    for (const testCase of cases) {
      startRequestInsight({ requestId: testCase.requestId })
      recordRequestInsightFetch(
        { requestId: testCase.requestId },
        { url: testCase.input, startTime: 100, durationMs: 1 }
      )
    }

    const requests = new Map(
      getRequestInsightsSnapshot().requests.map((request) => [
        request.requestId,
        request,
      ])
    )
    for (const testCase of cases) {
      expect(requests.get(testCase.requestId)?.fetches[0]?.url).toBe(
        testCase.expected
      )
    }

    startRequestInsight({ requestId: 'oversized' })
    recordRequestInsightFetch(
      { requestId: 'oversized' },
      {
        url: `https://example.com/${'x'.repeat(64 * 1024)}`,
        startTime: 100,
        durationMs: 1,
      }
    )
    expect(
      getRequestInsightsSnapshot().requests.find(
        (request) => request.requestId === 'oversized'
      )?.fetches[0]?.url
    ).toBeUndefined()

    startRequestInsight({ requestId: 'query-name' })
    recordRequestInsightFetch(
      { requestId: 'query-name' },
      {
        url: 'https://example.com/items?sk_live_SENTINEL',
        startTime: 100,
        durationMs: 1,
      }
    )
    expect(
      JSON.stringify(
        getRequestInsightsSnapshot().requests.find(
          (request) => request.requestId === 'query-name'
        )
      )
    ).not.toContain('sk_live_SENTINEL')
  })
})
