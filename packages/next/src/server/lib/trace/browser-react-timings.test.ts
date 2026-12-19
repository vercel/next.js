import type * as BrowserTimings from '../../../client/dev/react-render-timing'
import {
  getReactTimingGroups,
  getTraceItems,
} from '../../../next-devtools/dev-overlay/components/request-insights/trace-viewer'
import {
  applyRequestInsightsUpdate,
  createRequestInsightWindowDeltas,
  isValidRequestInsightsSnapshot,
  type LiveRequestInsight,
} from '../../../shared/lib/request-insights-live'
import { createRequestInsightsConnection } from '../../../client/dev/hot-reloader/app/request-insights-connection'
import {
  REACT_INCOMPLETE_SPAN_TYPE,
  MAX_REQUEST_INSIGHT_SPANS,
} from '../../../shared/lib/request-insights'
import { HMR_MESSAGE_SENT_TO_SERVER } from '../../dev/hot-reloader-types'
import { createBrowserReactTimingReceiver } from './browser-react-timings'
import {
  MAX_BROWSER_REACT_TIMING_REQUEST_BYTES,
  RequestInsightCorrelations,
} from './request-insights-correlation'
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
      const timings = spans.slice()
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
      expect(
        getRequestInsightsSnapshot().requests[0].spans.at(-1)
      ).toMatchObject({
        name: REACT_INCOMPLETE_SPAN_TYPE,
        attributes: { 'next.rsc.incomplete_reason': 'budget' },
      })
      first.dispose()
      receiver().send({ ...message(), decoderId: '1' })
      expect(spans).toHaveLength(timings.length)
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
      expect(spans).toHaveLength(connected ? 300 : 256)
      expect(
        getRequestInsightsWindowSnapshot().requests[0].reactTimingWarning
          ?.reason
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
    'keeps an active request warning after eviction and reconnect (has intervals: %s)',
    (hasIntervals) => {
      startRequestInsight({ ...owner, debugRequestId: 'abc' })
      setRequestInsightRootParent(owner, parent)
      const connection = receiver()
      const partial = { ...message([]), partial: true as const }
      connection.send(partial)
      const [initial] = getRequestInsightsWindowSnapshot().requests
      const warning = initial.reactTimingWarning
      expect(warning?.reason).toBe('transport')
      expect(initial.spans).toEqual([])
      const work = { ...owner, name: 'work', category: 'nextjs' } as const
      for (let i = 0; i <= MAX_REQUEST_INSIGHT_SPANS; i++) recordSpan(work)
      if (hasIntervals) connection.send()
      const neighbor = { requestId: 'neighbor', htmlRequestId: 'neighbor' }
      startRequestInsight(neighbor)
      recordSpan({ ...neighbor, name: 'work', category: 'nextjs' })
      completeRequestInsight(owner)
      connection.dispose()
      receiver().send(partial)
      recordSpan(work) // An ordinary late span still does not fit.

      const snapshot = getRequestInsightsWindowSnapshot()
      const after = snapshot.requests.find(
        (request) => request.requestId === owner.requestId
      )!
      expect(isValidRequestInsightsSnapshot(snapshot, true)).toBe(true)
      expect(after.spans).toHaveLength(MAX_REQUEST_INSIGHT_SPANS)
      expect(after.omittedSpans).toBe(hasIntervals ? 3 : 2)
      expect(after.reactTimingWarning).toEqual(warning)
      expect(
        snapshot.requests.find(
          (request) => request.requestId === neighbor.requestId
        )?.reactTimingWarning
      ).toBeUndefined()
      expect(
        getReactTimingGroups(
          getTraceItems(after, false),
          after.reactTimingWarning
        )
      ).toMatchObject([
        {
          incompleteReason: 'transport',
          components: hasIntervals ? [expect.any(Object)] : [],
        },
      ])

      const { reactTimingWarning: _warning, ...unwarned } = after
      const [delta] = createRequestInsightWindowDeltas(
        after,
        after.spanWindowStart,
        {
          spanOffset: after.spanWindowStart + after.spans.length,
          fetchOffset: 0,
        }
      )
      expect(delta.spans).toEqual([])
      expect(applyRequestInsightsUpdate([unwarned], 'window', delta)).toEqual({
        kind: 'applied',
        requests: [after],
      })
      const { reactTimingWarning: _omitted, ...olderDelta } = delta
      expect(applyRequestInsightsUpdate([after], 'window', olderDelta)).toEqual(
        {
          kind: 'applied',
          requests: [after],
        }
      )
      expect(
        applyRequestInsightsUpdate([after], 'window', {
          ...delta,
          spanOffset: delta.spanOffset - 1,
        })
      ).toEqual({ kind: 'stale' })
      expect(
        applyRequestInsightsUpdate([after], 'window', {
          ...delta,
          spanOffset: delta.spanOffset + 2,
        })
      ).toEqual({ kind: 'gap' })

      const publicRequest = getRequestInsightsSnapshot().requests.find(
        (request) => request.requestId === owner.requestId
      )!
      expect(publicRequest).not.toHaveProperty('reactTimingWarning')
      expect(publicRequest).not.toHaveProperty('spanWindowStart')
      expect(publicRequest.spans.slice(0, -1)).toEqual(after.spans)
      expect(publicRequest.spans.at(-1)).toMatchObject({
        name: REACT_INCOMPLETE_SPAN_TYPE,
        attributes: { 'next.rsc.incomplete_reason': 'transport' },
      })
      const legacy = {
        ...publicRequest,
        spanWindowStart: after.spanWindowStart,
      }
      expect(isValidRequestInsightsSnapshot({ requests: [legacy] }, true)).toBe(
        true
      )
      expect(getReactTimingGroups(getTraceItems(legacy, false))).toMatchObject([
        {
          incompleteReason: 'transport',
          components: hasIntervals ? [expect.any(Object)] : [],
        },
      ])
      expect(
        applyRequestInsightsUpdate([unwarned], 'window', {
          ...olderDelta,
          spans: legacy.spans.slice(-1),
        })
      ).toEqual({ kind: 'applied', requests: [legacy] })
      expect(
        applyRequestInsightsUpdate([after], 'window', {
          ...delta,
          spans: after.spans.slice(-1),
        })
      ).toEqual({ kind: 'gap' })
      // A recovery snapshot installs the same warning; a fresh legacy SYNC
      // without it is authoritative and must not inherit old metadata.
      let installed: LiveRequestInsight | undefined = unwarned
      const recover = createRequestInsightsConnection(
        {
          onRequestInsightsSnapshot(value, requireWindow) {
            if (!isValidRequestInsightsSnapshot(value, requireWindow))
              return false
            installed = value.requests.find(
              (request) => request.requestId === owner.requestId
            )
            return true
          },
          onRequestInsightsUpdate: () => false,
        },
        () => true
      )
      recover.sync({ requests: [unwarned] }, true)
      recover.update('window', delta)
      recover.recover(snapshot)
      expect(installed).toEqual(after)
      recover.sync({ requests: [unwarned] }, false)
      expect(installed).not.toHaveProperty('reactTimingWarning')
    }
  )

  it('keeps a colliding debug key ambiguous until its last member is removed', () => {
    const correlations = new RequestInsightCorrelations()
    const identity = { debugRequestId: 'decoder', htmlRequestId: 'document' }
    correlations.register({ ...identity, requestId: 'first' })
    correlations.register({ ...identity, requestId: 'second' })
    expect(correlations.get('decoder', 'document')).toBeUndefined()
    correlations.remove('second')
    expect(correlations.get('decoder', 'document')).toBeUndefined()
    correlations.remove('first')
    correlations.register({ ...identity, requestId: 'third' })
    expect(correlations.get('decoder', 'document')?.identity.requestId).toBe(
      'third'
    )
  })

  it('reclaims correlation bytes on replacement, removal and clear', () => {
    const correlations = new RequestInsightCorrelations()
    const identity = (index: number, debugRequestId = `decoder-${index}`) => ({
      requestId: `request-${index}`,
      debugRequestId,
      htmlRequestId: 'document',
    })
    const limit = MAX_BROWSER_REACT_TIMING_REQUEST_BYTES
    for (let index = 0; index < 5; index++)
      correlations.register(identity(index))
    for (let index = 0; index < 4; index++) {
      expect(
        correlations
          .getByRequestId(`request-${index}`)
          ?.browserTimings.reserve(limit)
      ).toBe(true)
    }
    const budget = correlations.getByRequestId('request-4')!.browserTimings
    expect(budget.reserve(1)).toBe(false)
    const previous = correlations.getByRequestId('request-0')
    correlations.register(identity(0))
    expect(correlations.getByRequestId('request-0')).toBe(previous)
    expect(budget.reserve(1)).toBe(false)
    correlations.register(identity(0, 'replacement'))
    expect(correlations.get('decoder-0', 'document')).toBeUndefined()
    expect(previous?.browserTimings.reserve(1)).toBe(false)
    expect(budget.reserve(limit)).toBe(true)
    correlations.remove('request-1')
    expect(
      correlations.get('replacement', 'document')?.browserTimings.reserve(limit)
    ).toBe(true)
    correlations.clear()
    correlations.register(identity(5))
    expect(
      correlations.getByRequestId('request-5')?.browserTimings.reserve(limit)
    ).toBe(true)
  })
})
