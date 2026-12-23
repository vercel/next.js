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
import { HMR_MESSAGE_SENT_TO_SERVER } from '../../dev/hot-reloader-types'
import { createBrowserReactTimingReceiver } from './browser-react-timings'
import {
  clearRequestInsightsForTest,
  completeRequestInsight,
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

const owner = { requestId: 'server-owned', htmlRequestId: 'document' }
const parent = { traceId: 'server-trace', spanId: 'server-parent' }
const originalObserver = Object.getOwnPropertyDescriptor(
  globalThis,
  'PerformanceObserver'
)

function record(id = 0, overrides = {}) {
  return {
    id: `decoded:${id}`,
    kind: 'component',
    name: 'Page',
    environment: 'Server',
    startTime: Date.now() - 10,
    durationMs: 5,
    ...overrides,
  }
}

function message(records: object[] = [record()], requestId = 'abc') {
  return {
    event: HMR_MESSAGE_SENT_TO_SERVER.REACT_DEBUG_TIMINGS,
    requestId,
    decoderId: '0',
    records,
  }
}

function receiver(documentId = owner.htmlRequestId, enabled = true) {
  const connection = createBrowserReactTimingReceiver(documentId, enabled)
  return {
    send(
      payload: ReturnType<typeof message> & { partial?: boolean } = message(),
      bytes = Buffer.byteLength(JSON.stringify(payload))
    ) {
      connection.receive(payload, bytes)
    },
    dispose: connection.dispose,
  }
}

function observer() {
  jest.useFakeTimers({ doNotFake: ['performance'] })
  let deliver!: (entries: object[]) => void
  Object.defineProperty(globalThis, 'PerformanceObserver', {
    configurable: true,
    value: class {
      constructor(callback: (list: { getEntries(): object[] }) => void) {
        deliver = (entries) => callback({ getEntries: () => entries })
      }
      observe() {}
    },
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

describe('browser React timing transport', () => {
  const spans: SpanStoreRecord[] = []

  function completedRequest() {
    startRequestInsight({ ...owner, debugRequestId: 'abc' })
    setRequestInsightRootParent(owner, parent)
    recordSpan({
      ...owner,
      ...parent,
      name: 'request',
      category: 'nextjs',
      durationMs: 20,
      status: 'ok',
      requestInsightRoot: true,
    })
    completeRequestInsight(owner)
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
    if (originalObserver)
      Object.defineProperty(globalThis, 'PerformanceObserver', originalObserver)
    else Reflect.deleteProperty(globalThis, 'PerformanceObserver')
    jest.useRealTimers()
  })

  it.each([false, true])(
    'accepts only the owning connection and server-selected parent (initial HTML: %s)',
    (initial) => {
      const identity = initial
        ? { requestId: 'document', htmlRequestId: 'document' }
        : { ...owner, debugRequestId: 'abc' }
      startRequestInsight(identity)
      const payload = message(
        [
          record(0, {
            requestId: 'forged',
            parentSpanId: 'forged',
            props: { secret: 'secret' },
          }),
        ],
        initial ? 'document' : 'abc'
      )
      const connection = receiver()
      connection.send(payload) // Not yet registered with a root span.
      setRequestInsightRootParent(
        { ...identity, source: 'proxy' },
        { ...parent, spanId: 'proxy-parent' }
      )
      connection.send(payload)
      setRequestInsightRootParent(identity, parent)
      receiver('other-document').send(payload)
      expect(spans).toEqual([])
      connection.send(payload)
      expect(spans).toMatchObject([
        {
          requestId: identity.requestId,
          htmlRequestId: identity.htmlRequestId,
          traceId: parent.traceId,
          parentSpanId: parent.spanId,
        },
      ])
      expect(JSON.stringify(spans)).not.toMatch(/forged|secret|props/)
    }
  )

  it('rejects IDs claimed by more than one request', () => {
    completedRequest()
    startRequestInsight({
      ...owner,
      requestId: 'second-owner',
      debugRequestId: 'abc',
    })
    receiver().send()
    expect(spans).toEqual([])
  })

  it('accepts new records but not replays on reconnect', () => {
    completedRequest()
    const first = receiver()
    first.send()
    first.dispose()
    receiver().send(message([record(0), record(1, { name: 'New' })]))
    expect(spans.map((span) => span.attributes?.['next.span_name'])).toEqual([
      'render Page',
      'render New',
    ])
  })

  it.each(['records', 'UTF-8 bytes'])(
    'bounds the entire request by %s even across reconnects',
    (budget) => {
      completedRequest()
      const first = receiver()
      const wide = budget === 'UTF-8 bytes'
      const fields = wide
        ? { name: '界'.repeat(256), environment: '界'.repeat(64) }
        : {}
      for (let i = 0; i <= 8192; i += 32) {
        first.send(
          message(Array.from({ length: 32 }, (_, j) => record(i + j, fields)))
        )
      }
      const timings = spans.slice(0, -1)
      if (wide) {
        expect(timings.length).toBeGreaterThan(0)
        expect(timings.length).toBeLessThan(8192)
        expect(
          timings.reduce(
            (size, span) => size + Buffer.byteLength(JSON.stringify(span)),
            0
          )
        ).toBeLessThanOrEqual(8 * 1024 * 1024)
      } else {
        expect(timings).toHaveLength(8192)
      }
      expect(spans.at(-1)).toMatchObject({
        name: REACT_INCOMPLETE_SPAN_TYPE,
        attributes: { 'next.rsc.incomplete_reason': 'budget' },
      })
      first.dispose()
      receiver().send({ ...message(), decoderId: '1' })
      expect(spans).toHaveLength(timings.length + 1)
    }
  )

  it('rejects malformed or oversized batches and ineligible connections', () => {
    completedRequest()
    const connection = receiver()
    for (const malformed of [
      { durationMs: -1 },
      { durationMs: Infinity },
      { kind: 'request' },
      { name: 'x'.repeat(257) },
    ]) {
      connection.send(message([record(0, malformed)]))
    }
    connection.send(message(), 64 * 1024 + 1)
    connection.send(message(Array.from({ length: 33 }, (_, i) => record(i))))
    receiver(owner.htmlRequestId, false).send()
    expect(spans).toEqual([])
  })

  it.each([true, false])(
    'bounds a burst of timings (HMR connected: %s)',
    (connected) => {
      completedRequest()
      const connection = receiver()
      const { deliver, observeReactTimings, setReactTimingSender } = observer()
      const send = (payload: string) =>
        connection.send(JSON.parse(payload), Buffer.byteLength(payload))
      if (connected) setReactTimingSender(send)
      observeReactTimings('abc')
      deliver(Array.from({ length: 300 }, (_, i) => measure('abc', `Page${i}`)))
      jest.runAllTimers()
      if (!connected) setReactTimingSender(send)
      expect(
        spans.filter(({ name }) => name !== REACT_INCOMPLETE_SPAN_TYPE)
      ).toHaveLength(connected ? 300 : 256)
      expect(
        spans.find(({ name }) => name === REACT_INCOMPLETE_SPAN_TYPE)
          ?.attributes?.['next.rsc.incomplete_reason']
      ).toBe(connected ? undefined : 'transport')
    }
  )

  it('keeps offline observations scoped to their request and omits raw await details', () => {
    const { deliver, observeReactTimings, setReactTimingSender } = observer()
    observeReactTimings('a')
    observeReactTimings('b')
    deliver([
      measure('unknown', 'unregistered'),
      measure('a', 'unsupported', { version: 2 }),
      measure('b', '\u200bSecond [Server]'),
      measure('a', 'await private URL', { kind: 'await', debugInfo: 'secret' }),
    ])
    jest.runAllTimers()
    const send = jest.fn()
    setReactTimingSender(send)
    expect(
      send.mock.calls.map(([payload]) => JSON.parse(payload))
    ).toMatchObject([
      { requestId: 'b', records: [{ name: 'Second' }] },
      { requestId: 'a', records: [{ name: 'async work' }] },
    ])
    expect(JSON.stringify(send.mock.calls)).not.toMatch(
      /private URL|secret|debugInfo/
    )
  })

  it('keeps late React errors visible without changing the completed request status', () => {
    completedRequest()
    receiver().send(message([record(0, { outcome: 'errored' })]))
    const [request] = getRequestInsightsSnapshot().requests
    expect(request.status).toBe('ok')
    expect(request.spans.at(-1)).toMatchObject({
      name: 'ReactServerComponents.component',
      status: 'error',
    })
  })

  it.each([true, false])(
    'keeps the Incomplete warning at the span cap (has intervals: %s)',
    (hasIntervals) => {
      completedRequest()
      const connection = receiver()
      if (hasIntervals) connection.send()
      const work = { ...owner, name: 'work', category: 'nextjs' } as const
      for (let i = hasIntervals ? 2 : 1; i < MAX_REQUEST_INSIGHT_SPANS; i++)
        recordSpan(work)
      const [full] = getRequestInsightsWindowSnapshot().requests
      const before = { ...full, spans: full.spans.slice() }
      expect(before.spans).toHaveLength(MAX_REQUEST_INSIGHT_SPANS)
      connection.send({ ...message([]), partial: true })
      recordSpan(work) // Ordinary late work still does not fit.

      const snapshot = getRequestInsightsWindowSnapshot()
      const [after] = snapshot.requests
      expect(isValidRequestInsightsSnapshot(snapshot, true)).toBe(true)
      expect(after.omittedSpans).toBe(1)
      expect(after.spans.slice(0, -1)).toEqual(before.spans)
      expect(getReactTimingGroups(getTraceItems(after, false))).toMatchObject([
        {
          incompleteReason: 'transport',
          components: hasIntervals ? [expect.any(Object)] : [],
        },
      ])
      const [delta] = createRequestInsightWindowDeltas(
        after,
        after.spanWindowStart,
        {
          spanOffset: before.spanWindowStart + before.spans.length,
          fetchOffset: 0,
        }
      )
      expect(updateRequestInsights([before], delta)).toEqual([after])
      expect(
        updateRequestInsights([before], {
          ...delta,
          spans: before.spans.slice(-1),
        })
      ).toBeNull()
    }
  )
})
