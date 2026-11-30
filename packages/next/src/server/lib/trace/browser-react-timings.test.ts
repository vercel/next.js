import {
  DecoderPromise,
  decoderConsole,
  decoderPerformance,
  decoderSetTimeout,
} from '../../../client/dev/react-decoder-host'
import {
  createBrowserReactTiming,
  setReactTimingSender,
} from '../../../client/dev/react-render-timing'
import { createBrowserReactTimingReceiver } from './browser-react-timings'
import {
  clearRequestInsightsForTest,
  completeRequestInsight,
  getRequestInsightForDebugRequest,
  registerRequestInsightsExporter,
  setRequestInsightRootParent,
  startRequestInsight,
} from './request-insights'
import {
  recordSpan,
  setSpanRecorderForTest,
  type SpanStoreRecord,
} from './span-store'
import { NEXT_REQUEST_ID_HEADER } from '../../../client/components/app-router-headers'
import { HMR_MESSAGE_SENT_TO_SERVER } from '../../dev/hot-reloader-types'
import { MAX_LIVE_COMPLETED_REQUEST_INSIGHTS } from '../../../shared/lib/request-insights'
import { MAX_BROWSER_REACT_TIMING_REQUEST_BYTES } from './request-insights-correlation'

const originalDevServer = process.env.__NEXT_DEV_SERVER
const originalRequestInsights = process.env.__NEXT_REQUEST_INSIGHTS

function start(requestId = 'server-owned', debugRequestId = 'abc') {
  startRequestInsight({
    requestId,
    debugRequestId,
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
  const receivers: ReturnType<typeof createBrowserReactTimingReceiver>[] = []

  function receiver(documentId = 'document', enabled = true) {
    const instance = createBrowserReactTimingReceiver(documentId, enabled)
    receivers.push(instance)
    return instance
  }

  beforeEach(() => {
    process.env.__NEXT_DEV_SERVER = '1'
    process.env.__NEXT_REQUEST_INSIGHTS = 'true'
    registerRequestInsightsExporter()
    setSpanRecorderForTest((span) => spans.push(span))
  })

  afterEach(() => {
    receivers.splice(0).forEach((instance) => instance.dispose())
    clearRequestInsightsForTest()
    setSpanRecorderForTest(undefined)
    spans.length = 0
    if (originalDevServer === undefined) delete process.env.__NEXT_DEV_SERVER
    else process.env.__NEXT_DEV_SERVER = originalDevServer
    if (originalRequestInsights === undefined) {
      delete process.env.__NEXT_REQUEST_INSIGHTS
    } else process.env.__NEXT_REQUEST_INSIGHTS = originalRequestInsights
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
    ingest.receive(payload, JSON.stringify(payload).length)
    expect(spans.filter((span) => span.name === timing.name)).toHaveLength(1)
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

  it('limits browser records for the whole request, across reconnects and time windows', () => {
    jest.useFakeTimers({ doNotFake: ['performance'] })
    start()
    finish()
    spans.length = 0
    const first = receiver()
    for (let batch = 0; batch < 257; batch++) {
      const records = Array.from(
        { length: 32 },
        (_, i) => message({ id: `decoded:${batch * 32 + i}` }).records[0]
      )
      first.receive({ ...message(), records }, 32_000)
    }
    expect(
      spans.filter((span) => span.name === 'ReactServerComponents.component')
    ).toHaveLength(8192)
    expect(
      spans.filter((span) => span.name === 'ReactServerComponents.incomplete')
    ).toHaveLength(1)
    first.dispose()
    jest.advanceTimersByTime(60_001)
    const second = receiver()
    const count = spans.length
    second.receive({ ...message(), decoderId: '1' }, 1000)
    second.receive(message({ id: 'decoded:9000' }), 1000)
    expect(spans).toHaveLength(count)
  })

  it('bounds retained UTF-8 bytes as well as the number of records', () => {
    start()
    finish()
    spans.length = 0
    const ingest = receiver()
    for (let i = 0; i < 1000; i++) {
      ingest.receive(
        message({
          id: `decoded:${i}`,
          name: '界'.repeat(256),
          componentPath: '界'.repeat(2048),
          source: {
            file: '界'.repeat(2048),
            line: 1,
            column: 1,
            methodName: 'Page',
          },
        }),
        32_000
      )
    }
    const timings = spans.filter(
      (span) => span.name === 'ReactServerComponents.component'
    )
    expect(timings.length).toBeGreaterThan(0)
    expect(timings.length).toBeLessThan(1000)
    expect(
      timings.reduce(
        (bytes, span) => bytes + Buffer.byteLength(JSON.stringify(span)),
        0
      )
    ).toBeLessThanOrEqual(8 * 1024 * 1024)
    expect(
      spans.filter((span) => span.name === 'ReactServerComponents.incomplete')
    ).toHaveLength(1)
    const count = spans.length
    receiver().receive({ ...message(), decoderId: '1' }, 1000)
    expect(spans).toHaveLength(count)
  })

  it('accepts initial HTML timings only from that document connection', () => {
    startRequestInsight({
      requestId: 'html-owned',
      htmlRequestId: 'html-owned',
    })
    startRequestInsight({
      requestId: 'html-owned',
      htmlRequestId: 'html-owned',
      kind: 'instant-insights',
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

  it('uses the registered server parent while the request is still streaming', () => {
    start()
    const identity = { requestId: 'server-owned' }
    setRequestInsightRootParent(identity, undefined)
    expect(
      getRequestInsightForDebugRequest('abc', 'document')?.parent
    ).toBeUndefined()
    setRequestInsightRootParent(identity, {
      traceId: 'live-trace',
      spanId: 'live-parent',
    })
    receiver().receive(message(), 1000)
    expect(spans).toHaveLength(1)
    expect(spans[0]).toMatchObject({
      requestId: 'server-owned',
      traceId: 'live-trace',
      parentSpanId: 'live-parent',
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

  it('bounds decoder state without evicting replay protection', () => {
    start()
    finish()
    spans.length = 0
    const ingest = receiver()
    for (let i = 0; i < 130; i++) {
      ingest.receive({ ...message(), decoderId: String(i) }, 1000)
    }
    expect(
      spans.filter((span) => span.name === 'ReactServerComponents.component')
    ).toHaveLength(128)
    expect(
      spans.filter((span) => span.name === 'ReactServerComponents.incomplete')
    ).toHaveLength(1)
    receiver().receive(message(), 1000)
    expect(spans).toHaveLength(129)
  })

  it('marks bounded client transport loss as partial observation', () => {
    jest.useFakeTimers({ doNotFake: ['performance'] })
    start()
    finish()
    spans.length = 0
    const ingest = receiver()
    setReactTimingSender((payload) => {
      expect(payload.length).toBeLessThanOrEqual(64 * 1024)
      ingest.receive(JSON.parse(payload), payload.length)
    })
    const timing = createBrowserReactTiming({ [NEXT_REQUEST_ID_HEADER]: 'abc' })
    timing.run(() => {
      for (let index = 0; index < 257; index++) {
        decoderPerformance.measure(`Page${index}`, {
          start: index,
          end: index + 1,
          detail: { devtools: { trackGroup: 'Server Components ⚛' } },
        })
      }
    })
    jest.runOnlyPendingTimers()
    expect(
      spans.filter((span) => span.name === 'ReactServerComponents.component')
    ).toHaveLength(256)
    expect(
      spans.find((span) => span.name === 'ReactServerComponents.incomplete')
    ).toMatchObject({
      parentSpanId: 'server-parent',
      attributes: {
        'next.rsc.observation_partial': true,
        'next.rsc.incomplete_reason': 'transport',
      },
    })
  })

  it('rejects unknown requests, wrong documents and ambiguous reused IDs', () => {
    const ingest = receiver()
    ingest.receive(message(), 1000)
    start()
    finish()
    spans.length = 0
    receiver('another-document').receive(message(), 1000)
    start('other-server-request')
    ingest.receive(message(), 1000)
    expect(getRequestInsightForDebugRequest('abc', 'document')).toBeUndefined()
    expect(spans).toEqual([])
  })

  it('reports transport loss only once per request, including across reconnects', () => {
    start()
    finish()
    spans.length = 0
    const ingest = receiver()
    const payload = message()
    ingest.receive(payload, 1000)
    ingest.receive(
      { ...payload, decoderId: '1', partial: true, records: [] },
      1000
    )
    expect(spans).toHaveLength(2)
    expect(spans[1].name).toBe('ReactServerComponents.incomplete')
    receiver().receive(
      { ...payload, decoderId: '2', partial: true, records: [] },
      1000
    )
    expect(spans).toHaveLength(2)
  })

  it('releases browser timing budget with normal history eviction and reset', () => {
    start()
    finish()
    expect(
      getRequestInsightForDebugRequest(
        'abc',
        'document'
      )?.browserTimings.reserve(MAX_BROWSER_REACT_TIMING_REQUEST_BYTES)
    ).toBe(true)
    for (let i = 0; i < 3; i++) {
      start(`request-${i}`, `f${i.toString(16)}`)
      finish(`request-${i}`)
      expect(
        getRequestInsightForDebugRequest(
          `f${i.toString(16)}`,
          'document'
        )?.browserTimings.reserve(MAX_BROWSER_REACT_TIMING_REQUEST_BYTES)
      ).toBe(true)
    }
    start('request-3', 'f3')
    finish('request-3')
    spans.length = 0
    receiver().receive({ ...message(), requestId: 'f3' }, 1000)
    expect(spans.map((span) => span.name)).toEqual([
      'ReactServerComponents.incomplete',
    ])
    for (let i = 4; i < MAX_LIVE_COMPLETED_REQUEST_INSIGHTS; i++) {
      start(`request-${i}`, `f${i.toString(16)}`)
      finish(`request-${i}`)
    }
    expect(getRequestInsightForDebugRequest('abc', 'document')).toBeUndefined()
    expect(getRequestInsightForDebugRequest('f4', 'document')).toBeDefined()
    spans.length = 0
    receiver().receive({ ...message(), requestId: 'f4' }, 1000)
    expect(spans.map((span) => span.name)).toEqual([
      'ReactServerComponents.component',
    ])
    clearRequestInsightsForTest()
    expect(getRequestInsightForDebugRequest('f4', 'document')).toBeUndefined()
  })

  it.each([
    { durationMs: -1 },
    { durationMs: Infinity },
    { startTime: NaN },
    { name: 'x'.repeat(257) },
    { environment: {} },
    { kind: 'request' },
    { source: { file: 'app.tsx', methodName: 'Page', line: -1, column: 1 } },
  ])('rejects malformed timing records %p', (record) => {
    start()
    finish()
    spans.length = 0
    receiver().receive(message(record), 1000)
    expect(spans).toEqual([])
  })

  it('rejects oversized messages and batches and disabled recording', () => {
    start()
    finish()
    spans.length = 0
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

  it('queues native timings before HMR connects and sends late callbacks after EOF', async () => {
    jest.useFakeTimers({ doNotFake: ['performance'] })
    setReactTimingSender(undefined)
    const send = jest.fn()
    const timing = createBrowserReactTiming({ [NEXT_REQUEST_ID_HEADER]: 'abc' })
    const reader = timing
      .wrapStream(
        new ReadableStream({
          start(controller) {
            controller.close()
          },
        })
      )
      .getReader()
    await reader.read()
    timing.run(() => {
      decoderSetTimeout(() => {
        decoderPerformance.measure('Page', {
          start: 1,
          end: 2,
          detail: { devtools: { trackGroup: 'Server Components ⚛' } },
        })
      }, 0)
    })
    jest.runAllTimers()
    expect(send).not.toHaveBeenCalled()
    setReactTimingSender(send)
    expect(send).toHaveBeenCalledTimes(1)
    expect(JSON.parse(send.mock.calls[0][0])).toMatchObject({
      requestId: 'abc',
      records: [{ name: 'Page', durationMs: 1 }],
    })
    expect(jest.getTimerCount()).toBe(0)
  })

  it('reports dropped offline decoders after reconnecting', () => {
    jest.useFakeTimers({ doNotFake: ['performance'] })
    setReactTimingSender(undefined)
    for (let index = 0; index < 33; index++) {
      const timing = createBrowserReactTiming({
        [NEXT_REQUEST_ID_HEADER]: `request-${index}`,
      })
      timing.run(() =>
        decoderPerformance.measure('Page', {
          start: index,
          end: index + 1,
          detail: { devtools: { trackGroup: 'Server Components ⚛' } },
        })
      )
    }
    jest.runOnlyPendingTimers()

    const unavailable = jest.fn(() => false)
    setReactTimingSender(unavailable)
    expect(unavailable).toHaveBeenCalledTimes(1)

    const send = jest.fn()
    setReactTimingSender(send)
    expect(send).toHaveBeenCalledTimes(33)
    expect(
      send.mock.calls
        .map(([payload]) => JSON.parse(payload))
        .find((payload) => payload.requestId === 'request-32')
    ).toMatchObject({ partial: true, records: [] })
    setReactTimingSender(undefined)
  })

  it('keeps overlapping Promise.all continuations in their original requests', async () => {
    const send = jest.fn()
    setReactTimingSender(send)
    const globalPromise = Promise
    let release!: () => void
    const sharedChunk = new Promise<void>((resolve) => {
      release = resolve
    })
    const first = createBrowserReactTiming({ [NEXT_REQUEST_ID_HEADER]: 'a' })
    const second = createBrowserReactTiming({ [NEXT_REQUEST_ID_HEADER]: 'b' })
    function render(timing: typeof first, name: string) {
      return timing.run(() =>
        DecoderPromise.all([sharedChunk]).then(() => {
          decoderPerformance.measure(name, {
            start: 1,
            end: 3,
            detail: { devtools: { trackGroup: 'Server Components ⚛' } },
          })
        })
      )
    }
    const a = render(first, 'First')
    const b = render(second, 'Second')
    release()
    await Promise.all([a, b])
    await new Promise<void>((resolve) => setTimeout(resolve, 0))
    expect(
      send.mock.calls.map(([payload]) => {
        const parsed = JSON.parse(payload)
        return [parsed.requestId, parsed.records[0].name]
      })
    ).toEqual([
      ['a', 'First'],
      ['b', 'Second'],
    ])
    expect(Promise).toBe(globalPromise)
  })

  it('retains an unsent batch across a closing socket and reconnect', () => {
    jest.useFakeTimers({ doNotFake: ['performance'] })
    const disconnected = jest.fn(() => false)
    setReactTimingSender(disconnected)
    const timing = createBrowserReactTiming({ [NEXT_REQUEST_ID_HEADER]: 'abc' })
    timing.run(() =>
      decoderPerformance.measure('Page', {
        start: 1,
        end: 2,
        detail: { devtools: { trackGroup: 'Server Components ⚛' } },
      })
    )
    jest.runAllTimers()
    expect(disconnected).toHaveBeenCalledTimes(1)
    const reconnected = jest.fn()
    setReactTimingSender(reconnected)
    expect(reconnected).toHaveBeenCalledTimes(1)
    expect(JSON.parse(reconnected.mock.calls[0][0])).toMatchObject({
      requestId: 'abc',
      records: [{ id: 'decoded:0', name: 'Page' }],
    })
    expect(jest.getTimerCount()).toBe(0)
  })

  it('forwards timestamp-only events without forwarding IO descriptions or props', async () => {
    jest.useFakeTimers({ doNotFake: ['performance'] })
    const send = jest.fn()
    setReactTimingSender(send)
    const timing = createBrowserReactTiming({ [NEXT_REQUEST_ID_HEADER]: 'a' })
    const timeStamp = console.timeStamp
    console.timeStamp = jest.fn()
    timing.run(() => {
      Reflect.apply(decoderConsole.timeStamp, decoderConsole, [
        'Component',
        1,
        2,
        'Primary',
        'Server Components ⚛',
      ])
      decoderPerformance.measure(
        'await fetch (https://example.test/?secret=1)',
        {
          start: 2,
          end: 3,
          detail: {
            devtools: {
              trackGroup: 'Server Components ⚛',
              properties: [['password', 'secret']],
            },
          },
        }
      )
    })
    jest.runAllTimers()
    const payload = send.mock.calls[0][0]
    expect(
      JSON.parse(payload).records.map((record: { name: string }) => record.name)
    ).toEqual(['Component', 'async work'])
    expect(payload).not.toContain('secret')
    expect(payload).not.toContain('password')
    console.timeStamp = timeStamp
  })
})
