import type * as BrowserTimings from '../../../client/dev/react-render-timing'
import {
  getReactTimingGroups,
  getTraceItems,
} from '../../../next-devtools/dev-overlay/components/request-insights/trace-viewer'
import {
  isValidRequestInsightsSnapshot,
  updateRequestInsights,
} from '../../../next-devtools/dev-overlay/shared'
import {
  createRequestInsightWindowDeltas,
  MAX_REQUEST_INSIGHT_SPANS,
  REACT_INCOMPLETE_SPAN_TYPE,
} from '../../../shared/lib/request-insights'
import { createBrowserReactTimingReceiver } from './browser-react-timings'
import {
  clearRequestInsightsForTest,
  completeRequestInsight,
  getRequestInsightForDebugRequest,
  getRequestInsightsSnapshot,
  getRequestInsightsWindowSnapshot,
  registerRequestInsightsExporter,
  setRequestInsightRootParent,
  startRequestInsight,
} from './request-insights'
import {
  recordSpan,
  setSpanRecorderForTest,
  type SpanStoreRecord,
} from './span-store'
import { HMR_MESSAGE_SENT_TO_SERVER } from '../../dev/hot-reloader-types'

const originalObserver = Object.getOwnPropertyDescriptor(
  globalThis,
  'PerformanceObserver'
)

function start(requestId = 'server-owned') {
  startRequestInsight({
    requestId,
    debugRequestId: 'abc',
    htmlRequestId: 'document',
  })
}

function finish(requestId = 'server-owned') {
  setRequestInsightRootParent(
    { requestId },
    { traceId: 'server-trace', spanId: 'server-parent' }
  )
  recordSpan({
    name: 'request',
    category: 'nextjs',
    requestId,
    htmlRequestId: 'document',
    traceId: 'server-trace',
    spanId: 'server-parent',
    startTime: Date.now() - 20,
    durationMs: 20,
    status: 'ok',
    attributes: { 'next.span_type': 'BaseServer.handleRequest' },
  })
  completeRequestInsight({ requestId })
}

function message(overrides = {}) {
  return {
    event: HMR_MESSAGE_SENT_TO_SERVER.REACT_DEBUG_TIMINGS,
    requestId: 'abc',
    decoderId: '0',
    records: [
      {
        id: 'decoded:0',
        kind: 'component',
        name: 'Page',
        environment: 'Server',
        startTime: Date.now() - 10,
        durationMs: 5,
        ...overrides,
      },
    ],
  }
}

describe('browser React timing transport', () => {
  const spans: SpanStoreRecord[] = []
  function receiver(documentId = 'document', enabled = true) {
    return createBrowserReactTimingReceiver(documentId, enabled)
  }

  function startFinishedRequest() {
    start()
    finish()
    spans.length = 0
  }

  beforeEach(() => {
    jest.replaceProperty(process, 'env', {
      ...process.env,
      __NEXT_DEV_SERVER: '1',
      __NEXT_REQUEST_INSIGHTS: 'true',
    })
    registerRequestInsightsExporter()
    setSpanRecorderForTest((span) => spans.push(span))
  })

  afterEach(() => {
    clearRequestInsightsForTest()
    setSpanRecorderForTest(undefined)
    spans.length = 0
    jest.restoreAllMocks()
    if (originalObserver) {
      Object.defineProperty(globalThis, 'PerformanceObserver', originalObserver)
    } else {
      Reflect.deleteProperty(globalThis, 'PerformanceObserver')
    }
    jest.useRealTimers()
  })

  it('rejects unregistered parents and strips browser-supplied context', () => {
    start()
    const ingest = receiver()
    const payload = message({
      traceId: 'forged',
      parentSpanId: 'forged',
      requestId: 'forged',
      props: { secret: 'must not leave browser' },
      ownerName: 'forged',
      source: { file: 'forged' },
    })
    ingest.receive(payload, JSON.stringify(payload).length)
    expect(spans).toEqual([])
    finish()
    expect(
      spans.filter((span) => span.name === 'ReactServerComponents.component')
    ).toEqual([])
    ingest.receive(payload, JSON.stringify(payload).length)
    const timing = spans.find(
      (span) => span.name === 'ReactServerComponents.component'
    )!
    expect(timing).toMatchObject({
      requestId: 'server-owned',
      traceId: 'server-trace',
      parentSpanId: 'server-parent',
      htmlRequestId: 'document',
    })
    expect(JSON.stringify(timing)).not.toMatch(/forged|secret|props/)
  })

  it('does not replay records after reconnecting', () => {
    start()
    setRequestInsightRootParent(
      { requestId: 'server-owned' },
      { traceId: 'server-trace', spanId: 'server-parent' }
    )
    const first = receiver()
    first.receive(message(), 1000)
    completeRequestInsight({ requestId: 'server-owned' })
    first.dispose()
    receiver().receive(message(), 1000)
    expect(spans).toHaveLength(1)
    receiver().receive(message({ id: 'decoded:1' }), 1000)
    expect(spans).toHaveLength(2)
  })

  it.each([false, true])(
    'bounds retention across reconnects and time windows (UTF-8 budget: %s)',
    (largeRecords) => {
      jest.useFakeTimers({ doNotFake: ['performance'] })
      startFinishedRequest()
      const first = receiver()
      for (let batch = 0; batch < 257; batch++) {
        const records = Array.from(
          { length: 32 },
          (_, i) =>
            message({
              id: `decoded:${batch * 32 + i}`,
              ...(largeRecords && {
                name: '界'.repeat(256),
                environment: '界'.repeat(64),
              }),
            }).records[0]
        )
        const batchMessage = { ...message(), records }
        first.receive(
          batchMessage,
          Buffer.byteLength(JSON.stringify(batchMessage))
        )
      }
      const timings = spans.slice(0, -1)
      if (largeRecords) {
        expect(timings.length).toBeGreaterThan(0)
        expect(timings.length).toBeLessThan(8192)
        expect(
          timings.reduce(
            (bytes, span) => bytes + Buffer.byteLength(JSON.stringify(span)),
            0
          )
        ).toBeLessThanOrEqual(8 * 1024 * 1024)
      } else {
        expect(timings).toHaveLength(8192)
      }
      expect(
        timings.every(({ name }) => name === 'ReactServerComponents.component')
      ).toBe(true)
      expect(spans.at(-1)).toMatchObject({
        name: REACT_INCOMPLETE_SPAN_TYPE,
        attributes: { 'next.rsc.incomplete_reason': 'budget' },
      })
      first.dispose()
      jest.advanceTimersByTime(60_001)
      const second = receiver()
      second.receive({ ...message(), decoderId: '1' }, 1000)
      second.receive(message({ id: 'decoded:9000' }), 1000)
      expect(spans).toHaveLength(timings.length + 1)
    }
  )

  it('accepts initial HTML timings only from that document connection', () => {
    startRequestInsight({
      requestId: 'html-owned',
      htmlRequestId: 'html-owned',
    })
    setRequestInsightRootParent(
      { requestId: 'html-owned' },
      { traceId: 'trace', spanId: 'parent' }
    )
    const payload = { ...message(), requestId: 'html-owned' }
    receiver('other-document').receive(payload, 100)
    expect(spans).toHaveLength(0)
    receiver('html-owned').receive(payload, 100)
    expect(spans).toHaveLength(1)
    expect(spans[0]).toMatchObject({
      requestId: 'html-owned',
      traceId: 'trace',
      parentSpanId: 'parent',
    })
  })

  it('does not register the proxy invocation as the page response parent', () => {
    start()
    setRequestInsightRootParent(
      { requestId: 'server-owned', source: 'proxy' },
      { traceId: 'proxy-trace', spanId: 'proxy-parent' }
    )
    expect(
      getRequestInsightForDebugRequest('abc', 'document')?.parent
    ).toBeUndefined()
    setRequestInsightRootParent(
      { requestId: 'server-owned' },
      { traceId: 'page-trace', spanId: 'page-parent' }
    )
    receiver().receive(message(), 1000)
    expect(spans).toHaveLength(1)
    expect(spans[0]).toMatchObject({
      traceId: 'page-trace',
      parentSpanId: 'page-parent',
    })
  })

  function createObserverHarness() {
    jest.useFakeTimers({ doNotFake: ['performance'] })
    let deliver!: (entries: object[]) => void
    class TestObserver {
      constructor(callback: (list: { getEntries(): object[] }) => void) {
        deliver = (entries) => callback({ getEntries: () => entries })
      }
      observe() {}
    }
    Object.defineProperty(globalThis, 'PerformanceObserver', {
      configurable: true,
      value: TestObserver,
    })
    let timings!: typeof BrowserTimings
    jest.isolateModules(() => {
      timings = jest.requireActual('../../../client/dev/react-render-timing')
    })
    return { ...timings, deliver: (entries: object[]) => deliver(entries) }
  }

  function measure(requestId: string, name: string, overrides = {}) {
    return {
      entryType: 'measure',
      name,
      startTime: 1,
      duration: 1,
      detail: {
        react: {
          version: 1,
          requestId,
          kind: 'component',
          outcome: 'completed',
          environment: 'Server',
          ...overrides,
        },
      },
    }
  }

  it.each([true, false])(
    'bounds the observer queue (connected: %s)',
    (connected) => {
      startFinishedRequest()
      const ingest = receiver()
      const { deliver, observeReactTimings, setReactTimingSender } =
        createObserverHarness()
      const send = (payload: string) => {
        expect(payload.length).toBeLessThanOrEqual(64 * 1024)
        ingest.receive(JSON.parse(payload), payload.length)
      }
      if (connected) setReactTimingSender(send)
      observeReactTimings('abc')
      const retained = connected ? 300 : 256
      deliver(
        Array.from({ length: connected ? retained : retained + 1 }, (_, i) =>
          measure('abc', `Page${i}`)
        )
      )
      jest.runOnlyPendingTimers()
      if (!connected) setReactTimingSender(send)

      expect(
        spans.filter(({ name }) => name === 'ReactServerComponents.component')
      ).toHaveLength(retained)
      expect(spans).toHaveLength(connected ? retained : retained + 1)
      if (!connected)
        expect(
          spans.find(({ name }) => name === REACT_INCOMPLETE_SPAN_TYPE)
        ).toMatchObject({
          parentSpanId: 'server-parent',
          attributes: {
            'next.rsc.observation_partial': true,
            'next.rsc.incomplete_reason': 'transport',
          },
        })
    }
  )

  it('keeps late React timing errors separate from the completed request status', () => {
    startFinishedRequest()
    const [before] = getRequestInsightsSnapshot().requests
    expect(before.status).toBe('ok')
    expect(before.completedAt).toBeDefined()

    const ingest = receiver()
    const rejectedAwait = message({ kind: 'await', outcome: 'errored' })
    ingest.receive(rejectedAwait, JSON.stringify(rejectedAwait).length)
    expect(getRequestInsightsSnapshot().requests[0].status).toBe('ok')

    const erroredComponent = message({ id: 'decoded:1', outcome: 'errored' })
    ingest.receive(erroredComponent, JSON.stringify(erroredComponent).length)
    const [after] = getRequestInsightsSnapshot().requests
    expect(after.spans.slice(-2)).toMatchObject([
      { name: 'ReactServerComponents.await', status: undefined },
      { name: 'ReactServerComponents.component', status: 'error' },
    ])
    expect(after.status).toBe('ok')
  })

  it.each([true, false])(
    'keeps a late incomplete warning at the completed span cap (has intervals: %s)',
    (hasIntervals) => {
      startFinishedRequest()
      const ingest = receiver()
      if (hasIntervals) ingest.receive(message(), 1000)
      const filled = MAX_REQUEST_INSIGHT_SPANS - (hasIntervals ? 2 : 1)
      for (let i = 0; i < filled; i++) {
        recordSpan({
          name: 'work',
          category: 'nextjs',
          requestId: 'server-owned',
        })
      }
      const [full] = getRequestInsightsWindowSnapshot().requests
      const before = { ...full, spans: full.spans.slice() }
      expect(before.spans).toHaveLength(MAX_REQUEST_INSIGHT_SPANS)
      expect(before.spans[0].spanId).toBe('server-parent')
      const partial = { ...message(), records: [], partial: true }
      ingest.receive(partial, 1000)
      ingest.dispose()
      receiver().receive(partial, 1000)
      recordSpan({
        name: 'late work',
        category: 'nextjs',
        requestId: 'server-owned',
      })

      const [snapshot] = getRequestInsightsSnapshot().requests
      const groups = getReactTimingGroups(getTraceItems(snapshot, false))
      expect(groups).toHaveLength(1)
      expect(groups[0].incompleteReason).toBe('transport')
      expect(groups[0].components).toHaveLength(hasIntervals ? 1 : 0)
      expect(snapshot.status).toBe('ok')
      expect(snapshot.omittedSpans).toBe(1)
      expect(snapshot.spans).toHaveLength(MAX_REQUEST_INSIGHT_SPANS + 1)
      expect(snapshot.spans.slice(0, -1)).toEqual(before.spans)

      const windowSnapshot = getRequestInsightsWindowSnapshot()
      expect(isValidRequestInsightsSnapshot(windowSnapshot, true)).toBe(true)
      const [{ spanWindowStart, ...after }] = windowSnapshot.requests
      const [delta] = createRequestInsightWindowDeltas(after, spanWindowStart, {
        spanOffset: before.spanWindowStart + before.spans.length,
        fetchOffset: before.fetches.length,
      })
      expect(updateRequestInsights([before], delta)).toEqual([
        { ...snapshot, spanWindowStart },
      ])
      expect(
        updateRequestInsights([before], {
          ...delta,
          spans: before.spans.slice(-1),
        })
      ).toBeNull()
    }
  )

  it('rejects unknown requests, wrong documents and ambiguous reused IDs', () => {
    const ingest = receiver()
    ingest.receive(message(), 1000)
    startFinishedRequest()
    receiver('another-document').receive(message(), 1000)
    start('other-server-request')
    ingest.receive(message(), 1000)
    expect(getRequestInsightForDebugRequest('abc', 'document')).toBeUndefined()
    expect(spans).toEqual([])
  })

  it.each([
    { durationMs: -1 },
    { durationMs: Infinity },
    { startTime: NaN },
    { name: 'x'.repeat(257) },
    { environment: {} },
    { kind: 'request' },
  ])('rejects malformed timing records %p', (record) => {
    startFinishedRequest()
    receiver().receive(message(record), 1000)
    expect(spans).toEqual([])
  })

  it('rejects oversized messages and batches and disabled recording', () => {
    startFinishedRequest()
    const payload = message()
    const ingest = receiver()
    ingest.receive(payload, 64 * 1024 + 1)
    ingest.receive(
      { ...payload, records: Array(33).fill(payload.records[0]) },
      1000
    )
    receiver('document', false).receive(payload, 1000)
    process.env.__NEXT_REQUEST_INSIGHTS = 'false'
    ingest.receive(payload, 1000)
    process.env.__NEXT_REQUEST_INSIGHTS = 'true'
    delete process.env.__NEXT_DEV_SERVER
    ingest.receive(payload, 1000)
    expect(spans).toEqual([])
  })

  it('keeps late measures attributed while HMR is offline', () => {
    const { deliver, observeReactTimings, setReactTimingSender } =
      createObserverHarness()
    expect(observeReactTimings('a')).toBe('a')
    expect(observeReactTimings('b')).toBe('b')
    deliver([measure('b', '\u200bSecond [Server]'), measure('a', 'First')])
    jest.runAllTimers()
    const send = jest.fn()
    setReactTimingSender(send)
    expect(
      send.mock.calls.map(([payload]) => JSON.parse(payload))
    ).toMatchObject([
      { requestId: 'b', records: [{ name: 'Second', durationMs: 1 }] },
      { requestId: 'a', records: [{ name: 'First', durationMs: 1 }] },
    ])
    expect(jest.getTimerCount()).toBe(0)
  })

  it('ignores unregistered and unsupported measures and strips await descriptions', () => {
    const { deliver, observeReactTimings, setReactTimingSender } =
      createObserverHarness()
    const send = jest.fn()
    setReactTimingSender(send)
    observeReactTimings('a')
    deliver([
      measure('unknown', 'Wrong request'),
      measure('a', 'Bad version', { version: 2 }),
      measure('a', 'Bad type', { kind: 'unknown' }),
      measure('a', 'await fetch (https://example.test/?secret=1)', {
        kind: 'await',
        debugInfo: { password: 'secret' },
      }),
    ])
    jest.runAllTimers()
    expect(send).toHaveBeenCalledTimes(1)
    const payload = send.mock.calls[0][0]
    expect(JSON.parse(payload).records).toMatchObject([{ name: 'async work' }])
    expect(payload).not.toMatch(/debugInfo|password|secret/)
  })
})
