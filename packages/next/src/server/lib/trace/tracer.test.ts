/**
 * @jest-environment node
 */

import { beginDevActivity } from './dev-activity'
import { trace as traceToFile } from '../../../trace/trace'
import { reporter } from '../../../trace/report'

import type {
  Context,
  ContextManager,
  TextMapGetter,
  TextMapPropagator,
  TextMapSetter,
  TracerProvider,
} from '@opentelemetry/api'
import type { WorkStore } from '../../app-render/work-async-storage.external'
import type { WorkUnitStore } from '../../app-render/work-unit-async-storage.external'
import {
  ROOT_CONTEXT,
  context,
  createContextKey,
  propagation,
  trace,
} from '@opentelemetry/api'

import {
  isLocalSpanRecordingEnabled,
  runWithLocalSpanSink,
  setSpanRecorderForTest,
  setLocalSpanExporter,
  type SpanStoreRecord,
} from './span-store'
import {
  traceLocalSpan,
  registerLocalSpanRecorder,
} from './local-span-recorder'
import {
  AppRouteRouteModuleSpan,
  AppRenderSpan,
  BaseServerSpan,
  InstrumentationSpan,
  LoadComponentsSpan,
  NextNodeServerSpan,
  NextServerSpan,
  NodeSpan,
  RouteModuleSpan,
  RouterSpan,
} from './constants'
import {
  clearRequestInsightsForTest,
  getRequestInsightsSnapshot,
  registerRequestInsightsExporter,
  startRequestInsight,
} from './request-insights'
import { runWithRequestInsightsIdentity } from './request-insights-identity'
import {
  BubbledError,
  recordSpanError,
  SpanKind,
  SpanStatusCode,
  getTracer,
  type Span,
} from './tracer'

const customContextKey = createContextKey('next.tracer.test.custom-context')
const originalDevServer = process.env.__NEXT_DEV_SERVER
const originalRequestInsights = process.env.__NEXT_REQUEST_INSIGHTS
const originalOtelVerbose = process.env.NEXT_OTEL_VERBOSE
const spanRecords: SpanStoreRecord[] = []

function getSpanRecords(filter: { name?: string } = {}): SpanStoreRecord[] {
  return spanRecords.filter(
    (span) => filter.name === undefined || span.name === filter.name
  )
}

function sdkSpan(spanId = '0123456789abcdef') {
  return trace.wrapSpanContext({
    traceId: '0123456789abcdef0123456789abcdef',
    spanId,
    traceFlags: 1,
  })
}

function installRecordingOtelProvider() {
  context.setGlobalContextManager(new TestContextManager())
  const delegateSpan = Object.assign(sdkSpan(), { isRecording: () => true })
  const recordStart = jest.fn((_name: string) => delegateSpan)
  trace.setGlobalTracerProvider({
    getTracer() {
      return {
        startSpan: recordStart,
        startActiveSpan(name: string, ...args: unknown[]) {
          const span = recordStart(name)
          const callback = args.at(-1) as (span: typeof delegateSpan) => unknown
          return context.with(trace.setSpan(context.active(), span), () =>
            callback(span)
          )
        },
      }
    },
  })
  return recordStart
}

const getter: TextMapGetter<Record<string, string | undefined>> = {
  keys: (carrier) => Object.keys(carrier),
  get: (carrier, key) => carrier[key],
}

class TestContextManager implements ContextManager {
  private currentContext: Context = ROOT_CONTEXT

  active(): Context {
    return this.currentContext
  }

  with<A extends unknown[], F extends (...args: A) => ReturnType<F>>(
    newContext: Context,
    fn: F,
    thisArg?: ThisParameterType<F>,
    ...args: A
  ): ReturnType<F> {
    const previousContext = this.currentContext
    this.currentContext = newContext
    try {
      return fn.apply(thisArg, args)
    } finally {
      this.currentContext = previousContext
    }
  }

  bind<T>(bindContext: Context, target: T): T {
    if (typeof target !== 'function') {
      return target
    }

    return ((...args: unknown[]) => {
      return this.with(
        bindContext,
        target as (...args: unknown[]) => unknown,
        undefined,
        ...args
      )
    }) as T
  }

  enable(): this {
    return this
  }

  disable(): this {
    this.currentContext = ROOT_CONTEXT
    return this
  }
}

class CustomPropagator implements TextMapPropagator {
  fields(): string[] {
    return ['x-custom']
  }

  inject(): void {}

  extract(
    extractedContext: Context,
    carrier: Record<string, string | undefined>,
    mapGetter: TextMapGetter<Record<string, string | undefined>>
  ): Context {
    const value = mapGetter.get(carrier, 'x-custom')
    if (!value || Array.isArray(value)) {
      return extractedContext
    }

    return extractedContext.setValue(customContextKey, value)
  }
}

// A minimal W3C `traceparent` propagator (`@opentelemetry/core` isn't a
// dependency here).
class TraceparentPropagator implements TextMapPropagator {
  fields(): string[] {
    return ['traceparent']
  }

  inject(
    injectedContext: Context,
    carrier: unknown,
    setter: TextMapSetter<unknown>
  ): void {
    const spanContext = trace.getSpanContext(injectedContext)
    if (!spanContext) return
    const flags = spanContext.traceFlags.toString(16).padStart(2, '0')
    setter.set(
      carrier,
      'traceparent',
      `00-${spanContext.traceId}-${spanContext.spanId}-${flags}`
    )
  }

  extract(
    extractedContext: Context,
    carrier: Record<string, string | undefined>,
    mapGetter: TextMapGetter<Record<string, string | undefined>>
  ): Context {
    const value = mapGetter.get(carrier, 'traceparent')
    const [, traceId, spanId, flags] =
      (typeof value === 'string' && value.split('-')) || []
    if (!traceId || !spanId || !flags) {
      return extractedContext
    }
    return trace.setSpanContext(extractedContext, {
      traceId,
      spanId,
      traceFlags: parseInt(flags, 16),
      isRemote: true,
    })
  }
}

describe('withPropagatedContext', () => {
  beforeEach(() => {
    context.disable()
    propagation.disable()
    context.setGlobalContextManager(new TestContextManager())
    propagation.setGlobalPropagator(new CustomPropagator())
  })

  afterEach(() => {
    propagation.disable()
    context.disable()
  })

  it('merges extracted context in force mode when no remote span exists', () => {
    const activeSpan = trace.wrapSpanContext({
      traceId: '0123456789abcdef0123456789abcdef',
      spanId: '0123456789abcdef',
      traceFlags: 1,
      isRemote: false,
    })
    const activeContext = trace.setSpan(ROOT_CONTEXT, activeSpan)

    const result = context.with(activeContext, () =>
      getTracer().withPropagatedContext(
        { 'x-custom': 'custom1' },
        () => {
          const scopedContext = context.active()
          return {
            customValue: scopedContext.getValue(customContextKey),
            activeSpanId: trace.getSpanContext(scopedContext)?.spanId,
          }
        },
        getter,
        true
      )
    )

    expect(result).toEqual({
      customValue: 'custom1',
      activeSpanId: '0123456789abcdef',
    })
  })
})

describe('trace context with the W3C propagator', () => {
  const TRACE_ID = '0af7651916cd43dd8448eb211c80319c'
  const SPAN_ID = 'b7ad6b7169203331'

  beforeEach(() => {
    context.disable()
    propagation.disable()
    context.setGlobalContextManager(new TestContextManager())
    propagation.setGlobalPropagator(new TraceparentPropagator())
  })

  afterEach(() => {
    propagation.disable()
    context.disable()
  })

  const withSpanContext = <T>(
    spanContext: Parameters<typeof trace.wrapSpanContext>[0],
    fn: () => T
  ) =>
    context.with(
      trace.setSpan(ROOT_CONTEXT, trace.wrapSpanContext(spanContext)),
      fn
    )

  it('prefers the carrier traceparent over the active span in force mode', () => {
    const result = withSpanContext(
      {
        traceId: '0123456789abcdef0123456789abcdef',
        spanId: '0123456789abcdef',
        traceFlags: 1,
        isRemote: false,
      },
      () =>
        getTracer().withPropagatedContext(
          { traceparent: `00-${TRACE_ID}-${SPAN_ID}-01` },
          () => trace.getSpanContext(context.active()),
          getter,
          true
        )
    )

    expect(result).toMatchObject({ traceId: TRACE_ID, spanId: SPAN_ID })
  })

  it('always includes the tracestate key in the trace context headers', () => {
    const spanContext = {
      traceId: TRACE_ID,
      spanId: SPAN_ID,
      traceFlags: 1,
      isRemote: false,
    }
    // A recording span, so OpenTelemetry counts as enabled.
    const span = Object.assign(trace.wrapSpanContext(spanContext), {
      isRecording: () => true,
    })

    const result = context.with(trace.setSpan(ROOT_CONTEXT, span), () =>
      getTracer().getTraceContextHeaders()
    )

    expect(result).toStrictEqual({
      traceparent: `00-${TRACE_ID}-${SPAN_ID}-01`,
      tracestate: undefined,
    })
  })
})

describe('local span recording', () => {
  beforeEach(() => {
    process.env.__NEXT_DEV_SERVER = '1'
    delete process.env.NEXT_OTEL_VERBOSE
    setSpanRecorderForTest((span) => spanRecords.push(span))
    registerLocalSpanRecorder()
  })

  afterEach(() => {
    if (originalDevServer === undefined) {
      delete process.env.__NEXT_DEV_SERVER
    } else {
      process.env.__NEXT_DEV_SERVER = originalDevServer
    }
    if (originalOtelVerbose === undefined) {
      delete process.env.NEXT_OTEL_VERBOSE
    } else {
      process.env.NEXT_OTEL_VERBOSE = originalOtelVerbose
    }
    context.disable()
    trace.disable()
    setSpanRecorderForTest(undefined)
    spanRecords.length = 0
  })

  it.each([
    ['without', false],
    ['with', true],
  ])(
    'propagates root span attributes from nested spans %s a context manager',
    (_, withContextManager) => {
      if (withContextManager) {
        context.setGlobalContextManager(new TestContextManager())
      }
      let root: Map<string, unknown> | undefined
      getTracer().trace(NextServerSpan.getRequestHandler, () => {
        getTracer().trace(BaseServerSpan.handleRequest, () => {
          getTracer().trace(NodeSpan.runHandler, () => {
            getTracer().trace(AppRenderSpan.getBodyResult, () => {
              getTracer().setRootSpanAttribute('next.route', '/nested')
            })
          })
          root = getTracer().getRootSpanAttributes()
        })
      })
      expect(root?.get('next.span_type')).toBe(BaseServerSpan.handleRequest)
      expect(root?.get('next.route')).toBe('/nested')
    }
  )

  it('does not mirror spans by default', () => {
    setSpanRecorderForTest(undefined)

    const result = getTracer().trace(NodeSpan.runHandler, () => 'result')

    expect(result).toBe('result')
    expect(getSpanRecords()).toEqual([])
  })

  it('records a local-only trace only while a worker sink is active', async () => {
    setSpanRecorderForTest(undefined)
    const workerRecords: SpanStoreRecord[] = []
    registerLocalSpanRecorder({ sinkOnly: true })

    getTracer().trace(NodeSpan.runHandler, () => undefined)
    expect(workerRecords).toEqual([])

    await runWithLocalSpanSink(
      (span) => workerRecords.push(span),
      () => {
        expect(isLocalSpanRecordingEnabled()).toBe(true)
        return getTracer().trace(
          LoadComponentsSpan.loadRouteModule,
          { spanName: 'load route module' },
          () => getTracer().trace(NodeSpan.runHandler, () => Promise.resolve())
        )
      }
    )

    const loadSpan = workerRecords.find(
      (span) => span.name === 'load route module'
    )!
    const handlerSpan = workerRecords.find(
      (span) => span.name === NodeSpan.runHandler
    )!
    expect(loadSpan.parentSpanId).toBeUndefined()
    expect(handlerSpan).toEqual(
      expect.objectContaining({
        traceId: loadSpan.traceId,
        parentSpanId: loadSpan.spanId,
      })
    )
    getTracer().trace(NodeSpan.runHandler, () => undefined)
    expect(workerRecords).toHaveLength(2)
    registerLocalSpanRecorder()
  })

  it('records non-vanilla trace and wrapped spans for request insights', () => {
    process.env.__NEXT_DEV_SERVER = 'true'

    getTracer().trace(BaseServerSpan.render, () => undefined)
    const wrappedLoadComponents = getTracer().wrap(
      LoadComponentsSpan.loadComponents,
      () => undefined
    )
    wrappedLoadComponents()

    expect(getSpanRecords()).toEqual([
      expect.objectContaining({
        name: BaseServerSpan.render,
        attributes: expect.objectContaining({
          'next.span_category': 'nextjs',
        }),
      }),
      expect.objectContaining({
        name: LoadComponentsSpan.loadComponents,
        attributes: expect.objectContaining({
          'next.span_category': 'nextjs',
        }),
      }),
    ])
  })

  it('only exports non-vanilla spans when verbose tracing is enabled', () => {
    process.env.__NEXT_DEV_SERVER = 'true'
    const exportedSpans: string[] = []
    const delegateSpan = trace.wrapSpanContext({
      traceId: '0123456789abcdef0123456789abcdef',
      spanId: '0123456789abcdef',
      traceFlags: 1,
    })
    trace.setGlobalTracerProvider({
      getTracer() {
        return {
          startSpan(name: string) {
            exportedSpans.push(name)
            return delegateSpan
          },
          startActiveSpan(...args: unknown[]) {
            exportedSpans.push(args[0] as string)
            const callback = args.at(-1) as (
              span: typeof delegateSpan
            ) => unknown
            return callback(delegateSpan)
          },
        }
      },
    })

    getTracer().trace(BaseServerSpan.render, () => undefined)
    expect(exportedSpans).toEqual([])

    getTracer().trace(NodeSpan.runHandler, () => undefined)
    expect(exportedSpans).toEqual([NodeSpan.runHandler])

    getTracer().trace(LoadComponentsSpan.loadRouteModule, () => undefined)
    expect(exportedSpans).toEqual([
      NodeSpan.runHandler,
      LoadComponentsSpan.loadRouteModule,
    ])

    getTracer().trace(RouteModuleSpan.prepare, () => undefined)
    getTracer().trace(AppRouteRouteModuleSpan.loadUserland, () => undefined)
    getTracer().trace(RouteModuleSpan.loadManifests, () => undefined)
    getTracer().trace(InstrumentationSpan.register, () => undefined)
    getTracer().trace(InstrumentationSpan.loadModule, () => undefined)
    expect(exportedSpans).toEqual([
      NodeSpan.runHandler,
      LoadComponentsSpan.loadRouteModule,
      RouteModuleSpan.prepare,
      AppRouteRouteModuleSpan.loadUserland,
      InstrumentationSpan.register,
      InstrumentationSpan.loadModule,
    ])

    process.env.NEXT_OTEL_VERBOSE = '1'
    getTracer().trace(BaseServerSpan.render, () => undefined)
    getTracer().trace(RouteModuleSpan.loadManifests, () => undefined)
    getTracer().trace(InstrumentationSpan.loadModule, () => undefined)
    expect(exportedSpans).toEqual([
      NodeSpan.runHandler,
      LoadComponentsSpan.loadRouteModule,
      RouteModuleSpan.prepare,
      AppRouteRouteModuleSpan.loadUserland,
      InstrumentationSpan.register,
      InstrumentationSpan.loadModule,
      BaseServerSpan.render,
      RouteModuleSpan.loadManifests,
      InstrumentationSpan.loadModule,
    ])
  })

  it.each([false, true])(
    'lets the SDK activate its span (local recording: %s)',
    (recordLocally) => {
      if (!recordLocally) setSpanRecorderForTest(undefined)
      context.setGlobalContextManager(new TestContextManager())
      const parent = sdkSpan()
      const delegate = sdkSpan('1123456789abcdef')
      const startSpan = () => {
        throw new Error('The SDK must activate this span')
      }
      const startActiveSpan = (...args: unknown[]) => {
        const fn = args.at(-1) as (span: Span) => unknown
        expect(trace.getSpan(context.active())).toBe(parent)
        return context.with(trace.setSpan(context.active(), delegate), () =>
          fn(delegate)
        )
      }
      trace.setGlobalTracerProvider({
        getTracer: () => ({ startSpan, startActiveSpan }),
      })

      context.with(trace.setSpan(ROOT_CONTEXT, parent), () => {
        getTracer().trace(NodeSpan.runHandler, (span) => {
          expect(trace.getSpan(context.active())).toBe(delegate)
          expect(getTracer().getActiveScopeSpan()).toBe(span)
          expect(span === delegate).toBe(!recordLocally)
        })
        expect(trace.getSpan(context.active())).toBe(parent)
      })

      expect(getSpanRecords()).toEqual(
        recordLocally
          ? [
              expect.objectContaining({
                name: NodeSpan.runHandler,
                spanId: delegate.spanContext().spanId,
                parentSpanId: parent.spanContext().spanId,
              }),
            ]
          : []
      )
    }
  )

  it('keeps the OTel request span as the root across local-only spans', () => {
    process.env.__NEXT_REQUEST_INSIGHTS = 'true'
    const startSpan = installRecordingOtelProvider()

    // A dev request's spans. Request Insights records all of them, but only
    // `handleRequest` is exported.
    const rootAttributes = getTracer().trace(
      NextServerSpan.getRequestHandler,
      () =>
        getTracer().trace(
          RouterSpan.invokeRender,
          { spanName: 'route to render' },
          () =>
            getTracer().trace(BaseServerSpan.handleRequest, () => {
              getTracer().trace(BaseServerSpan.render, () =>
                getTracer().setRootSpanAttribute('next.route', '/page')
              )
              return getTracer().getRootSpanAttributes()
            })
        )
    )

    expect(startSpan.mock.calls.map(([name]) => name)).toEqual([
      BaseServerSpan.handleRequest,
    ])
    expect(rootAttributes?.get('next.span_type')).toBe(
      BaseServerSpan.handleRequest
    )
    expect(rootAttributes?.get('next.route')).toBe('/page')
    const [routerSpan] = getSpanRecords({ name: 'route to render' })
    const [requestSpan] = getSpanRecords({
      name: BaseServerSpan.handleRequest,
    })
    expect(requestSpan?.parentSpanId).toBe(routerSpan?.spanId)
    expect(getSpanRecords({ name: BaseServerSpan.render })).toHaveLength(1)
  })

  it('keeps the OTel request root with verbose tracing', () => {
    process.env.__NEXT_REQUEST_INSIGHTS = 'true'
    process.env.NEXT_OTEL_VERBOSE = '1'
    const startSpan = installRecordingOtelProvider()

    const rootAttributes = getTracer().trace(
      RouterSpan.invokeRender,
      { spanName: 'route to render', localOnly: true },
      () =>
        getTracer().trace(BaseServerSpan.handleRequest, () => {
          getTracer().setRootSpanAttribute('next.route', '/page')
          return getTracer().getRootSpanAttributes()
        })
    )

    expect(startSpan.mock.calls.map(([name]) => name)).toEqual([
      BaseServerSpan.handleRequest,
    ])
    expect(rootAttributes?.get('next.span_type')).toBe(
      BaseServerSpan.handleRequest
    )
    expect(rootAttributes?.get('next.route')).toBe('/page')
    expect(getSpanRecords({ name: 'route to render' })).toHaveLength(1)
  })

  it('keeps request root attributes without an OTel provider', () => {
    process.env.__NEXT_REQUEST_INSIGHTS = 'true'
    context.setGlobalContextManager(new TestContextManager())

    const rootAttributes = getTracer().trace(
      RouterSpan.invokeRender,
      { spanName: 'route to render', localOnly: true },
      () =>
        getTracer().trace(BaseServerSpan.handleRequest, () => {
          getTracer().setRootSpanAttribute('next.route', '/page')
          return getTracer().getRootSpanAttributes()
        })
    )

    expect(rootAttributes?.get('next.span_type')).toBe(
      BaseServerSpan.handleRequest
    )
    expect(rootAttributes?.get('next.route')).toBe('/page')
  })

  it('does not record or export hidden spans', () => {
    process.env.__NEXT_DEV_SERVER = 'true'
    let receivedSpan: unknown = 'not-called'
    const startSpan = jest.fn()
    const startActiveSpan = jest.fn()
    trace.setGlobalTracerProvider({
      getTracer() {
        return { startSpan, startActiveSpan }
      },
    })

    getTracer().trace(BaseServerSpan.render, { hideSpan: true }, (span) => {
      receivedSpan = span
    })

    expect(receivedSpan).toBeUndefined()
    expect(getSpanRecords()).toEqual([])
    expect(startSpan).not.toHaveBeenCalled()
    expect(startActiveSpan).not.toHaveBeenCalled()
  })

  it('bypasses local span handling outside the dev server', () => {
    delete process.env.__NEXT_DEV_SERVER
    let receivedSpan: unknown = 'not-called'

    const result = getTracer().trace(NodeSpan.runHandler, (span) => {
      receivedSpan = span
      return 'result'
    })

    expect(result).toBe('result')
    expect(receivedSpan).toBeUndefined()
    expect(getSpanRecords()).toEqual([])
  })

  it('records sync trace calls without an OTel provider', () => {
    const result = getTracer().trace(
      NodeSpan.runHandler,
      {
        spanName: 'test.sync',
        attributes: {
          'next.route': '/products/[id]',
        },
      },
      () => 'result'
    )

    expect(result).toBe('result')
    expect(getSpanRecords({ name: 'test.sync' })).toEqual([
      expect.objectContaining({
        name: 'test.sync',
        route: '/products/[id]',
        status: 'ok',
        traceId: expect.stringMatching(/^[0-9a-f]{32}$/),
        spanId: expect.stringMatching(/^[0-9a-f]{16}$/),
        durationMs: expect.any(Number),
        attributes: expect.objectContaining({
          'next.route': '/products/[id]',
          'next.span_category': 'nextjs',
          'next.span_name': 'test.sync',
          'next.span_type': NodeSpan.runHandler,
        }),
      }),
    ])
  })

  it('records an explicit end time', () => {
    const startTime = Date.now() - 10
    const endTime = startTime + 5

    getTracer().trace(
      InstrumentationSpan.register,
      { startTime, endTime },
      () => undefined
    )

    expect(getSpanRecords({ name: InstrumentationSpan.register })).toEqual([
      expect.objectContaining({ durationMs: 5 }),
    ])
  })

  it('records app render fetch spans without an OTel provider', async () => {
    const result = await getTracer().trace(
      AppRenderSpan.fetch,
      {
        kind: SpanKind.CLIENT,
        spanName: 'fetch GET https://example.vercel.sh/',
        attributes: {
          'next.span_category': 'application',
          'http.url': 'https://example.vercel.sh/',
          'http.method': 'GET',
          'net.peer.name': 'example.vercel.sh',
        },
      },
      async () => 'response'
    )

    expect(result).toBe('response')
    expect(
      getSpanRecords({ name: 'fetch GET https://example.vercel.sh/' })
    ).toEqual([
      expect.objectContaining({
        name: 'fetch GET https://example.vercel.sh/',
        status: 'ok',
        attributes: expect.objectContaining({
          'next.span_name': 'fetch GET https://example.vercel.sh/',
          'next.span_type': AppRenderSpan.fetch,
          'next.span_category': 'application',
          'http.url': 'https://example.vercel.sh/',
          'http.method': 'GET',
          'net.peer.name': 'example.vercel.sh',
        }),
      }),
    ])
  })

  it('keeps OTel-isolated spans out of the active OTel context', async () => {
    process.env.__NEXT_DEV_SERVER = 'true'
    process.env.NEXT_OTEL_VERBOSE = '1'
    context.disable()
    context.setGlobalContextManager(new TestContextManager())

    const exportedSpans: string[] = []
    const foregroundSpan = trace.wrapSpanContext({
      traceId: '0123456789abcdef0123456789abcdef',
      spanId: '0123456789abcdef',
      traceFlags: 1,
    })
    trace.setGlobalTracerProvider({
      getTracer() {
        return {
          startSpan(name: string) {
            exportedSpans.push(name)
            return foregroundSpan
          },
          startActiveSpan(...args: unknown[]) {
            exportedSpans.push(args[0] as string)
            const callback = args.at(-1) as (
              span: typeof foregroundSpan
            ) => unknown
            return callback(foregroundSpan)
          },
        }
      },
    })

    const foregroundContext = trace.setSpan(ROOT_CONTEXT, foregroundSpan)
    let activeSpanDuringLocalWork
    let activeSpanDuringNestedLocalWork
    let activeSpanDuringNextTrace
    let activeSpanDuringDirectWithSpan

    await context.with(foregroundContext, () =>
      traceLocalSpan(
        { name: 'Instant Insights', parentSpan: null },
        async () => {
          activeSpanDuringLocalWork = trace.getSpan(context.active())
          await traceLocalSpan(
            { name: 'Prepare validation inputs' },
            async () => {
              activeSpanDuringNestedLocalWork = trace.getSpan(context.active())
              getTracer().trace(NextNodeServerSpan.createComponentTree, () => {
                activeSpanDuringNextTrace = trace.getSpan(context.active())
              })
              const directSpan = getTracer().startSpan(
                NextNodeServerSpan.getLayoutOrPageModule
              )
              getTracer().withSpan(directSpan, () => {
                activeSpanDuringDirectWithSpan = trace.getSpan(context.active())
              })
              directSpan.end()
            }
          )
        }
      )
    )

    expect(activeSpanDuringLocalWork).toBe(foregroundSpan)
    expect(activeSpanDuringNestedLocalWork).toBe(foregroundSpan)
    expect(activeSpanDuringNextTrace).toBe(foregroundSpan)
    expect(activeSpanDuringDirectWithSpan).toBe(foregroundSpan)
    expect(exportedSpans).toEqual([])

    const rootRecord = getSpanRecords({ name: 'Instant Insights' })[0]
    const childRecord = getSpanRecords({
      name: 'Prepare validation inputs',
    })[0]
    const nestedNextRecord = getSpanRecords({
      name: NextNodeServerSpan.createComponentTree,
    })[0]
    const directNextRecord = getSpanRecords({
      name: NextNodeServerSpan.getLayoutOrPageModule,
    })[0]

    expect(rootRecord.parentSpanId).toBeUndefined()
    expect(rootRecord.traceId).not.toBe(foregroundSpan.spanContext().traceId)
    expect(childRecord).toEqual(
      expect.objectContaining({
        traceId: rootRecord.traceId,
        parentSpanId: rootRecord.spanId,
      })
    )
    expect(nestedNextRecord).toEqual(
      expect.objectContaining({
        traceId: rootRecord.traceId,
        parentSpanId: childRecord.spanId,
      })
    )
    expect(directNextRecord).toEqual(
      expect.objectContaining({
        traceId: rootRecord.traceId,
        parentSpanId: childRecord.spanId,
      })
    )
  })

  it('exports nested spans under the OpenTelemetry delegate of a local span', async () => {
    process.env.__NEXT_DEV_SERVER = 'true'
    context.disable()
    context.setGlobalContextManager(new TestContextManager())

    const validateSpan = Object.assign(
      trace.wrapSpanContext({
        traceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        spanId: 'aaaaaaaaaaaaaaaa',
        traceFlags: 1,
      }),
      { isRecording: () => true }
    )
    const childSpan = trace.wrapSpanContext({
      traceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
      spanId: 'bbbbbbbbbbbbbbbb',
      traceFlags: 1,
    })
    const exportedParents: Array<[string, string | undefined]> = []
    const startSpan = (name: string, _options: unknown, ctx?: Context) => {
      exportedParents.push([
        name,
        trace.getSpanContext(ctx ?? context.active())?.spanId,
      ])
      return name === 'validate route (app) /page' ? validateSpan : childSpan
    }
    trace.setGlobalTracerProvider({
      getTracer() {
        return {
          startSpan,
          startActiveSpan(...args: unknown[]) {
            startSpan(args[0] as string, undefined)
            const callback = args.at(-1) as (span: typeof childSpan) => unknown
            return context.with(
              trace.setSpan(context.active(), childSpan),
              () => callback(childSpan)
            )
          },
        }
      },
    })

    await traceLocalSpan(
      {
        name: 'Instant Insights',
        parentSpan: null,
        openTelemetry: {
          name: 'validate route (app) /page',
          options: { root: true },
        },
      },
      () =>
        traceLocalSpan(
          // Inherits the root's non-isolation.
          { name: 'Prepare validation inputs' },
          async () => {
            getTracer().trace(
              NextNodeServerSpan.createComponentTree,
              () => undefined
            )
            // Not on the allowlist: recorded locally, not exported.
            getTracer().trace(BaseServerSpan.render, () => undefined)
          }
        )
    )

    expect(exportedParents).toEqual([
      ['validate route (app) /page', undefined],
      [NextNodeServerSpan.createComponentTree, 'aaaaaaaaaaaaaaaa'],
    ])

    const rootRecord = getSpanRecords({ name: 'Instant Insights' })[0]
    const childRecord = getSpanRecords({
      name: 'Prepare validation inputs',
    })[0]
    const nestedNextRecord = getSpanRecords({
      name: NextNodeServerSpan.createComponentTree,
    })[0]
    expect(rootRecord).toEqual(
      expect.objectContaining({
        traceId: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
        spanId: 'aaaaaaaaaaaaaaaa',
        parentSpanId: undefined,
      })
    )
    expect(childRecord.parentSpanId).toBe(rootRecord.spanId)
    expect(nestedNextRecord.parentSpanId).toBe(childRecord.spanId)
  })

  it.each(['implicit', 'explicit', 'newer public'])(
    'preserves public context and local parenting with an %s parent',
    (mode) => {
      context.setGlobalContextManager(new TestContextManager())
      const publicParent = sdkSpan()
      const publicChild = sdkSpan('1123456789abcdef')
      const activePublic = mode === 'newer public' ? publicChild : publicParent
      context.with(trace.setSpan(ROOT_CONTEXT, publicParent), () => {
        getTracer().trace(
          AppRenderSpan.renderToReadableStream,
          (localParent) => {
            expect(getTracer().getActiveScopeSpan()).toBe(localParent)
            expect(trace.getSpan(context.active())).toBe(publicParent)
            getTracer().withSpan(localParent!, () => {
              expect(trace.getSpan(context.active())).toBe(publicParent)
            })
            context.with(trace.setSpan(context.active(), activePublic), () => {
              expect(getTracer().getActiveScopeSpan()).toBe(
                mode === 'newer public' ? publicChild : localParent
              )
              getTracer().trace(
                AppRenderSpan.fetch,
                {
                  ...(mode === 'explicit' ? { parentSpan: localParent } : {}),
                },
                () => expect(trace.getSpan(context.active())).toBe(activePublic)
              )
            })
            expect(getTracer().getActiveScopeSpan()).toBe(localParent)
          }
        )
      })
      const parent = getSpanRecords({
        name: AppRenderSpan.renderToReadableStream,
      })[0]
      expect(parent.parentSpanId).toBe(publicParent.spanContext().spanId)
      expect(
        getSpanRecords({ name: AppRenderSpan.fetch })[0].parentSpanId
      ).toBe(
        mode === 'newer public'
          ? publicChild.spanContext().spanId
          : parent.spanId
      )
    }
  )

  it('does not borrow an unrelated public span for an explicit local root', () => {
    context.setGlobalContextManager(new TestContextManager())
    const localRoot = getTracer().startSpan(
      AppRenderSpan.renderToReadableStream
    )
    const unrelated = sdkSpan()

    context.with(trace.setSpan(ROOT_CONTEXT, unrelated), () => {
      getTracer().withSpan(localRoot, () => {
        expect(trace.getSpan(context.active())).toBeUndefined()
        expect(getTracer().getActiveScopeSpan()).toBe(localRoot)
      })
      getTracer().trace(AppRenderSpan.fetch, { parentSpan: localRoot }, () => {
        expect(trace.getSpan(context.active())).toBeUndefined()
      })
      expect(trace.getSpan(context.active())).toBe(unrelated)
    })
    localRoot.end()
  })

  it('keeps a local helper under its local scope inside a newer public span', async () => {
    context.setGlobalContextManager(new TestContextManager())
    const publicChild = sdkSpan()

    await getTracer().trace(AppRenderSpan.renderToReadableStream, () =>
      context.with(trace.setSpan(context.active(), publicChild), () =>
        traceLocalSpan({ name: 'local helper' }, async () => undefined)
      )
    )

    const parent = getSpanRecords({
      name: AppRenderSpan.renderToReadableStream,
    })[0]
    expect(getSpanRecords({ name: 'local helper' })[0]).toEqual(
      expect.objectContaining({
        traceId: parent.traceId,
        parentSpanId: parent.spanId,
      })
    )
  })

  it('updates the local scope attributes inside a newer public span', () => {
    context.setGlobalContextManager(new TestContextManager())
    const publicChild = sdkSpan()

    getTracer().trace(AppRenderSpan.renderToReadableStream, () => {
      context.with(trace.setSpan(context.active(), publicChild), () => {
        getTracer().setRootSpanAttribute('next.route', '/dashboard')
      })
    })

    expect(
      getSpanRecords({ name: AppRenderSpan.renderToReadableStream })[0]
        .attributes
    ).toEqual(expect.objectContaining({ 'next.route': '/dashboard' }))
  })

  it('mirrors span mutations made through the OTel span API', () => {
    const result = getTracer().trace(
      NodeSpan.runHandler,
      { spanName: 'test.mutated' },
      (span) => {
        span?.setAttribute('http.status_code', 200)
        span?.setAttributes({
          'next.route': '/mutated',
        })
        span?.addEvent('test.event', {
          'next.phase': 'render',
        })
        span?.updateName('test.mutated.updated')
        return 'result'
      }
    )

    expect(result).toBe('result')
    expect(getSpanRecords({ name: 'test.mutated.updated' })).toEqual([
      expect.objectContaining({
        name: 'test.mutated.updated',
        route: '/mutated',
        attributes: expect.objectContaining({
          'http.status_code': 200,
          'next.route': '/mutated',
        }),
        events: [
          expect.objectContaining({
            name: 'test.event',
            attributes: {
              'next.phase': 'render',
            },
          }),
        ],
      }),
    ])
  })

  it('mirrors span status without a thrown error', () => {
    const result = getTracer().trace(
      NodeSpan.runHandler,
      { spanName: 'test.status' },
      (span) => {
        span?.setStatus({
          code: SpanStatusCode.ERROR,
          message: 'status failed',
        })
        return 'result'
      }
    )

    expect(result).toBe('result')
    expect(getSpanRecords({ name: 'test.status' })).toEqual([
      expect.objectContaining({
        name: 'test.status',
        status: 'error',
        error: {
          message: 'status failed',
        },
      }),
    ])
  })

  it('records async trace calls when the returned promise settles', async () => {
    const result = await getTracer().trace(
      NodeSpan.runHandler,
      { spanName: 'test.async' },
      async () => {
        await Promise.resolve()
        return 'result'
      }
    )

    expect(result).toBe('result')
    expect(getSpanRecords({ name: 'test.async' })).toEqual([
      expect.objectContaining({
        name: 'test.async',
        status: 'ok',
        durationMs: expect.any(Number),
      }),
    ])
  })

  it('records callback trace calls when done is called', () => {
    const result = getTracer().trace(
      NodeSpan.runHandler,
      { spanName: 'test.callback' },
      (_span, done) => {
        done?.()
        return 'result'
      }
    )

    expect(result).toBe('result')
    expect(getSpanRecords({ name: 'test.callback' })).toEqual([
      expect.objectContaining({
        name: 'test.callback',
        status: 'ok',
        durationMs: expect.any(Number),
      }),
    ])
  })

  it('records callback trace calls consistently with an OTel provider', () => {
    const delegateSpan = trace.wrapSpanContext({
      traceId: '0123456789abcdef0123456789abcdef',
      spanId: '0123456789abcdef',
      traceFlags: 1,
    })
    trace.setGlobalTracerProvider({
      getTracer() {
        return {
          startSpan() {
            return delegateSpan
          },
          startActiveSpan(...args: unknown[]) {
            const callback = args.at(-1) as (
              span: typeof delegateSpan
            ) => unknown
            return callback(delegateSpan)
          },
        }
      },
    })

    const result = getTracer().trace(
      NodeSpan.runHandler,
      { spanName: 'test.callback.provider' },
      (_span, done) => {
        done?.()
        return 'result'
      }
    )

    expect(result).toBe('result')
    expect(getSpanRecords({ name: 'test.callback.provider' })).toEqual([
      expect.objectContaining({
        status: 'ok',
        traceId: '0123456789abcdef0123456789abcdef',
        spanId: '0123456789abcdef',
      }),
    ])
  })

  it('records direct spans with active local parent identity', () => {
    const parentSpan = getTracer().startSpan(NodeSpan.runHandler, {
      attributes: { 'next.page': 'parent' },
    })
    let childSpanId: string | undefined

    getTracer().withSpan(parentSpan, () => {
      expect(getTracer().getActiveScopeSpan()).toBe(parentSpan)

      const childSpan = getTracer().startSpan(AppRenderSpan.fetch, {
        attributes: {
          'next.page': 'child',
          'next.span_category': 'application',
        },
      })
      childSpanId = childSpan.spanContext().spanId
      childSpan.end()
    })
    parentSpan.end()

    const records = getSpanRecords()
    const parentRecord = records.find(
      (record) => record.attributes?.['next.page'] === 'parent'
    )
    const childRecord = records.find(
      (record) => record.attributes?.['next.page'] === 'child'
    )

    expect(parentRecord).toEqual(
      expect.objectContaining({
        name: NodeSpan.runHandler,
        parentSpanId: undefined,
        attributes: expect.objectContaining({
          'next.span_category': 'nextjs',
        }),
      })
    )
    expect(childRecord).toEqual(
      expect.objectContaining({
        name: AppRenderSpan.fetch,
        spanId: childSpanId,
        traceId: parentRecord?.traceId,
        parentSpanId: parentRecord?.spanId,
        attributes: expect.objectContaining({
          'next.span_category': 'application',
        }),
      })
    )
  })

  it('records thrown errors before rethrowing', () => {
    expect(() =>
      getTracer().trace(NodeSpan.runHandler, { spanName: 'test.error' }, () => {
        throw new Error('boom')
      })
    ).toThrow('boom')

    expect(getSpanRecords({ name: 'test.error' })).toEqual([
      expect.objectContaining({
        name: 'test.error',
        status: 'error',
        error: {
          type: 'Error',
          message: 'boom',
        },
      }),
    ])
  })

  it('groups local spans by existing async storage without adding extra attributes', () => {
    jest.isolateModules(() => {
      // TODO(as-any): pre-existing cast, not yet reviewed
      // eslint-disable-next-line @next/internal/no-as-any
      const previousAsyncLocalStorage = (globalThis as any).AsyncLocalStorage
      let setIsolatedSpanRecorderForTest:
        | typeof setSpanRecorderForTest
        | undefined
      try {
        const { AsyncLocalStorage } =
          require('node:async_hooks') as typeof import('node:async_hooks')
        // TODO(as-any): pre-existing cast, not yet reviewed
        // eslint-disable-next-line @next/internal/no-as-any
        ;(globalThis as any).AsyncLocalStorage = AsyncLocalStorage

        const { workAsyncStorage } =
          require('../../app-render/work-async-storage.external') as typeof import('../../app-render/work-async-storage.external')
        const { workUnitAsyncStorage } =
          require('../../app-render/work-unit-async-storage.external') as typeof import('../../app-render/work-unit-async-storage.external')
        ;({ setSpanRecorderForTest: setIsolatedSpanRecorderForTest } =
          require('./span-store') as typeof import('./span-store'))
        setIsolatedSpanRecorderForTest((span) => spanRecords.push(span))
        const { registerLocalSpanRecorder: registerIsolatedLocalSpanRecorder } =
          require('./local-span-recorder') as typeof import('./local-span-recorder')
        registerIsolatedLocalSpanRecorder()
        const { getTracer: getIsolatedTracer } =
          require('./tracer') as typeof import('./tracer')

        const workStore = {
          page: '/products/[id]/page',
          route: '/products/[id]',
          cacheComponentsEnabled: true,
        } as WorkStore
        const requestStore = {
          type: 'request',
          phase: 'render',
          isHmrRefresh: true,
        } as WorkUnitStore

        workAsyncStorage.run(workStore, () =>
          workUnitAsyncStorage.run(requestStore, () => {
            getIsolatedTracer().trace(
              NodeSpan.runHandler,
              { spanName: 'test.als.outer' },
              (outerSpan) => {
                expect(getIsolatedTracer().getActiveScopeSpan()).toBe(outerSpan)
                getIsolatedTracer().trace(
                  NodeSpan.runHandler,
                  { spanName: 'test.als.inner' },
                  (innerSpan) => {
                    expect(getIsolatedTracer().getActiveScopeSpan()).toBe(
                      innerSpan
                    )
                    return 'result'
                  }
                )
              }
            )
          })
        )

        const records = getSpanRecords()
        const traceIds = new Set(records.map((record) => record.traceId))
        const outerRecord = records.find(
          (record) => record.name === 'test.als.outer'
        )
        const innerRecord = records.find(
          (record) => record.name === 'test.als.inner'
        )

        expect(records).toHaveLength(2)
        expect(traceIds.size).toBe(1)
        expect(innerRecord?.parentSpanId).toBe(outerRecord?.spanId)
        expect(records).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              name: 'test.als.inner',
              attributes: expect.objectContaining({
                'next.span_name': 'test.als.inner',
                'next.span_type': NodeSpan.runHandler,
              }),
            }),
            expect.objectContaining({
              name: 'test.als.outer',
            }),
          ])
        )
        expect(
          records.some(
            (record) => record.attributes?.['next.work_unit.type'] !== undefined
          )
        ).toBe(false)
      } finally {
        setIsolatedSpanRecorderForTest?.(undefined)
        if (previousAsyncLocalStorage === undefined) {
          // TODO(as-any): pre-existing cast, not yet reviewed
          // eslint-disable-next-line @next/internal/no-as-any
          delete (globalThis as any).AsyncLocalStorage
        } else {
          // TODO(as-any): pre-existing cast, not yet reviewed
          // eslint-disable-next-line @next/internal/no-as-any
          ;(globalThis as any).AsyncLocalStorage = previousAsyncLocalStorage
        }
      }
    })
  })
})

describe('background request insights', () => {
  beforeEach(() => {
    context.disable()
    process.env.__NEXT_DEV_SERVER = '1'
    process.env.__NEXT_REQUEST_INSIGHTS = 'true'
    registerLocalSpanRecorder()
    registerRequestInsightsExporter()
    clearRequestInsightsForTest()
  })

  afterEach(() => {
    context.disable()
    if (originalRequestInsights === undefined)
      delete process.env.__NEXT_REQUEST_INSIGHTS
    else process.env.__NEXT_REQUEST_INSIGHTS = originalRequestInsights
    if (originalDevServer === undefined) delete process.env.__NEXT_DEV_SERVER
    else process.env.__NEXT_DEV_SERVER = originalDevServer
    clearRequestInsightsForTest()
    setLocalSpanExporter(undefined)
  })

  it('keeps concurrent compilation and late completion on the originating request', async () => {
    const identities = ['first', 'second'].map((requestId) => ({
      requestId,
      htmlRequestId: requestId,
      url: `/${requestId}`,
    }))
    for (const identity of identities) startRequestInsight(identity)
    const spans = await Promise.all(
      identities.map((identity) =>
        runWithRequestInsightsIdentity(identity, async () => {
          await Promise.resolve()
          const activity = beginDevActivity(identity.url, {
            type: 'compile-path',
          })
          expect(activity).toBeDefined()
          return activity!
        })
      )
    )
    runWithRequestInsightsIdentity(identities[1], () => spans[0].finish())
    runWithRequestInsightsIdentity(identities[0], () => spans[1].finish())
    const { requests } = getRequestInsightsSnapshot()
    expect(requests).toHaveLength(2)
    for (const identity of identities) {
      const request = requests.find(
        (entry) => entry.requestId === identity.requestId
      )!
      expect(request.kind).toBe('request')
      expect(request.spans).toHaveLength(1)
      expect(request.spans[0].name).toBe(identity.url)
    }
  })

  it('gives unrelated background compilations separate activities', () => {
    beginDevActivity('first compilation', { type: 'compile-path' })?.finish()
    beginDevActivity('second compilation', { type: 'compile-path' })?.finish()
    const { requests } = getRequestInsightsSnapshot()
    expect(requests).toHaveLength(2)
    expect(new Set(requests.map((request) => request.requestId)).size).toBe(2)
    expect(requests.every((request) => request.completedAt !== undefined)).toBe(
      true
    )
  })

  it('keeps background HMR separate from its completed startup parent', () => {
    const startup = beginDevActivity('start-dev-server')!
    startup.finish()
    beginDevActivity('background-task', { parent: startup })?.finish()
    const { requests } = getRequestInsightsSnapshot()
    expect(requests.map((request) => request.route)).toEqual([
      'start-dev-server',
      'background-task',
    ])
    expect(requests.every((request) => request.completedAt !== undefined)).toBe(
      true
    )
  })

  it('keeps setup under startup and completes only the root once', () => {
    const startup = beginDevActivity('start-dev-server', { startTime: 100 })!
    const setup = beginDevActivity('setup-dev-bundler', {
      parent: startup,
      startTime: 120,
    })!
    setup.finish('ok', 140)
    const unfinished = getRequestInsightsSnapshot().requests
    expect(unfinished).toHaveLength(1)
    expect(unfinished[0].completedAt).toBeUndefined()
    startup.finish('ok', 150)
    startup.finish('error', 160)
    const [row] = getRequestInsightsSnapshot().requests
    expect(row).toMatchObject({
      kind: 'background',
      completedAt: 150,
      durationMs: 50,
    })
    expect(row.spans).toHaveLength(2)
    const root = row.spans.find((span) => span.name === 'start-dev-server')!
    const child = row.spans.find((span) => span.name === 'setup-dev-bundler')!
    expect(root).toMatchObject({ spanId: expect.any(String), status: 'ok' })
    expect(child).toMatchObject({
      parentSpanId: root.spanId,
      traceId: root.traceId,
    })
  })

  it('keeps file reporting and Request Insights records independent', () => {
    const report = jest.spyOn(reporter, 'report').mockImplementation(() => {})
    try {
      const file = traceToFile('file-only')
      beginDevActivity('dev-only', { startTime: 100 })?.finish('ok', 110)
      file.stop()
      expect(report).toHaveBeenCalledTimes(1)
      expect(report).toHaveBeenCalledWith(
        expect.objectContaining({ name: 'file-only', id: file.getId() })
      )
      const [row] = getRequestInsightsSnapshot().requests
      expect(row.spans).toEqual([
        expect.objectContaining({
          name: 'dev-only',
          startTime: 100,
          durationMs: 10,
          spanId: expect.any(String),
        }),
      ])
    } finally {
      report.mockRestore()
    }
  })

  it('does not start an activity outside the dev server', () => {
    delete process.env.__NEXT_DEV_SERVER
    expect(beginDevActivity('compile-path')).toBeUndefined()
    expect(getRequestInsightsSnapshot().requests).toEqual([])
  })

  it('keeps request insights disabled unless opted in', () => {
    delete process.env.__NEXT_REQUEST_INSIGHTS
    expect(beginDevActivity('compile-path')).toBeUndefined()
    expect(getRequestInsightsSnapshot().requests).toEqual([])
  })
})

describe('recordSpanError', () => {
  function createSpan() {
    return {
      recordException: jest.fn(),
      setAttribute: jest.fn(),
      setStatus: jest.fn(),
      end: jest.fn(),
    }
  }

  it('records the error on the span without ending it', () => {
    const span = createSpan()
    const error = new TypeError('boom')

    recordSpanError(span as unknown as Span, error)

    expect(span.recordException).toHaveBeenCalledWith(error)
    expect(span.setAttribute).toHaveBeenCalledWith('error.type', 'TypeError')
    expect(span.setStatus).toHaveBeenCalledWith({
      code: SpanStatusCode.ERROR,
      message: 'boom',
    })
    expect(span.end).not.toHaveBeenCalled()
  })

  it('only marks bubbled errors', () => {
    const span = createSpan()

    recordSpanError(span as unknown as Span, new BubbledError(true))

    expect(span.setAttribute).toHaveBeenCalledWith('next.bubble', true)
    expect(span.recordException).not.toHaveBeenCalled()
    expect(span.setStatus).not.toHaveBeenCalled()
    expect(span.end).not.toHaveBeenCalled()
  })
})

describe('isOpenTelemetryEnabled', () => {
  afterEach(() => {
    trace.disable()
    jest.restoreAllMocks()
  })

  it('treats the default NoopTracerProvider delegate as disabled even when constructor.name is minified away', () => {
    trace.disable()
    const defaultDelegate = (
      trace.getTracerProvider() as unknown as {
        getDelegate: () => { constructor: Function }
      }
    ).getDelegate()
    const origNameDesc = Object.getOwnPropertyDescriptor(
      defaultDelegate.constructor,
      'name'
    )
    Object.defineProperty(defaultDelegate.constructor, 'name', {
      value: '',
      configurable: true,
    })
    try {
      expect(defaultDelegate.constructor.name).toBe('')
      expect(getTracer().isOpenTelemetryEnabled()).toBe(false)
      expect(getTracer().isTracingActive()).toBe(false)

      trace.setGlobalTracerProvider({
        getTracer: () => ({
          startSpan: jest.fn(),
          startActiveSpan: jest.fn(),
        }),
      } as unknown as TracerProvider)
      expect(getTracer().isOpenTelemetryEnabled()).toBe(true)
      expect(getTracer().isTracingActive()).toBe(true)
    } finally {
      if (origNameDesc) {
        Object.defineProperty(defaultDelegate.constructor, 'name', origNameDesc)
      }
    }
  })
})
