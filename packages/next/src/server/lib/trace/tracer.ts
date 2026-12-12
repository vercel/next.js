import type { FetchEventResult } from '../../web/types'
import type { TextMapSetter } from '@opentelemetry/api'
import type { SpanTypes } from './constants'
import type { LocalSpanRecorder } from './local-span-recorder'
import {
  BaseServerSpan,
  LogSpanAllowList,
  NextVanillaSpanAllowlist,
} from './constants'
import { getRegisteredLocalSpanRecorder } from './local-span-recorder-registry'

import type {
  Context,
  ContextAPI,
  Span,
  SpanOptions,
  Tracer,
  AttributeValue,
  TextMapGetter,
} from 'next/dist/compiled/@opentelemetry/api'
import { isThenable } from '../../../shared/lib/is-thenable'

const NEXT_OTEL_PERFORMANCE_PREFIX = process.env.NEXT_OTEL_PERFORMANCE_PREFIX

let api: typeof import('next/dist/compiled/@opentelemetry/api')

function getLocalSpanRecorder(): LocalSpanRecorder | undefined {
  if (process.env.__NEXT_DEV_SERVER) {
    return getRegisteredLocalSpanRecorder()
  } else {
    return undefined
  }
}

// we want to allow users to use their own version of @opentelemetry/api if they
// want to, so we try to require it first, and if it fails we fall back to the
// version that is bundled with Next.js
// this is because @opentelemetry/api has to be synced with the version of
// @opentelemetry/tracing that is used, and we don't want to force users to use
// the version that is bundled with Next.js.
// the API is ~stable, so this should be fine
if (process.env.NEXT_RUNTIME === 'edge') {
  api = require('@opentelemetry/api') as typeof import('@opentelemetry/api')
} else {
  try {
    api = require('@opentelemetry/api') as typeof import('@opentelemetry/api')
  } catch (err) {
    api =
      require('next/dist/compiled/@opentelemetry/api') as typeof import('next/dist/compiled/@opentelemetry/api')
  }
}

const { context, propagation, trace, SpanStatusCode, SpanKind, ROOT_CONTEXT } =
  api

export class BubbledError extends Error {
  constructor(
    public readonly bubble?: boolean,
    public readonly result?: FetchEventResult
  ) {
    super()
  }
}

export function isBubbledError(error: unknown): error is BubbledError {
  if (typeof error !== 'object' || error === null) return false
  return error instanceof BubbledError
}

/**
 * Records `error` on `span` the way a span traced with `NextTracer.trace` that
 * throws it does, without ending the span.
 */
export const recordSpanError = (span: Span, error?: Error) => {
  if (isBubbledError(error) && error.bubble) {
    span.setAttribute('next.bubble', true)
  } else {
    if (error) {
      span.recordException(error)
      span.setAttribute('error.type', error.name)
    }
    span.setStatus({ code: SpanStatusCode.ERROR, message: error?.message })
  }
}

const closeSpanWithError = (
  span: Span,
  error?: Error,
  endTime?: Parameters<Span['end']>[0]
) => {
  recordSpanError(span, error)
  span.end(endTime)
}

type TracerSpanOptions = Omit<SpanOptions, 'attributes'> & {
  endTime?: Parameters<Span['end']>[0]
  parentSpan?: Span
  spanName?: string
  attributes?: Partial<Record<AttributeNames, AttributeValue | undefined>>
  hideSpan?: boolean
}

interface NextTracer {
  getContext(): ContextAPI

  /**
   * Instruments a function by automatically creating a span activated on its
   * scope.
   *
   * The span will automatically be finished when one of these conditions is
   * met:
   *
   * * The function returns a promise, in which case the span will finish when
   * the promise is resolved or rejected.
   * * The function takes a callback as its second parameter, in which case the
   * span will finish when that callback is called.
   * * The function doesn't accept a callback and doesn't return a promise, in
   * which case the span will finish at the end of the function execution.
   *
   */
  trace<T>(
    type: SpanTypes,
    fn: (span?: Span, done?: (error?: Error) => any) => Promise<T>
  ): Promise<T>
  trace<T>(
    type: SpanTypes,
    fn: (span?: Span, done?: (error?: Error) => any) => T
  ): T
  trace<T>(
    type: SpanTypes,
    options: TracerSpanOptions,
    fn: (span?: Span, done?: (error?: Error) => any) => Promise<T>
  ): Promise<T>
  trace<T>(
    type: SpanTypes,
    options: TracerSpanOptions,
    fn: (span?: Span, done?: (error?: Error) => any) => T
  ): T

  /**
   * Wrap a function to automatically create a span activated on its
   * scope when it's called.
   *
   * The span will automatically be finished when one of these conditions is
   * met:
   *
   * * The function returns a promise, in which case the span will finish when
   * the promise is resolved or rejected.
   * * The function takes a callback as its last parameter, in which case the
   * span will finish when that callback is called.
   * * The function doesn't accept a callback and doesn't return a promise, in
   * which case the span will finish at the end of the function execution.
   */
  wrap<T = (...args: Array<any>) => any>(type: SpanTypes, fn: T): T
  wrap<T = (...args: Array<any>) => any>(
    type: SpanTypes,
    options: TracerSpanOptions,
    fn: T
  ): T
  wrap<T = (...args: Array<any>) => any>(
    type: SpanTypes,
    options: (...args: any[]) => TracerSpanOptions,
    fn: T
  ): T

  /**
   * Starts and returns a new Span representing a logical unit of work.
   *
   * This method do NOT modify the current Context by default. In result, any inner span will not
   * automatically set its parent context to the span created by this method unless manually activate
   * context via `tracer.getContext().with`. `trace`, or `wrap` is generally recommended as it gracefully
   * handles context activation. (ref: https://github.com/open-telemetry/opentelemetry-js/issues/1923)
   */
  startSpan(type: SpanTypes): Span
  startSpan(type: SpanTypes, options: TracerSpanOptions): Span

  /**
   * Returns currently activated span if current context is in the scope of the span.
   * Returns undefined otherwise.
   */
  getActiveScopeSpan(): Span | undefined

  /**
   * Returns trace propagation data for the currently active context. The format is equal to data provided
   * through the OpenTelemetry propagator API.
   */
  getTracePropagationData(): ClientTraceDataEntry[]

  /**
   * Returns the W3C trace context (`traceparent` / `tracestate`) of the
   * currently active context, as produced by the configured propagator.
   * Returns `undefined` when OpenTelemetry is not enabled, no span context is
   * active, or the propagator doesn't produce a `traceparent`.
   */
  getTraceContextHeaders(): TraceContextHeaders | undefined

  /**
   * Whether OpenTelemetry is enabled: a tracer provider is registered, or a
   * recording span is active.
   */
  isOpenTelemetryEnabled(): boolean

  /**
   * Whether the currently active context has a valid span context: an active
   * span, or a remote parent extracted from incoming trace headers.
   */
  hasActiveSpanContext(): boolean

  /**
   * Executes a function with the given span set as the active span in the context.
   * This allows child spans created within the function to automatically parent to this span.
   */
  withSpan<T>(span: Span, fn: () => T): T
}

type NextAttributeNames =
  | 'next.route'
  | 'next.page'
  | 'next.rsc'
  | 'next.segment'
  | 'next.span_category'
  | 'next.span_name'
  | 'next.span_type'
  | 'next.clientComponentLoadCount'
type OTELAttributeNames = `http.${string}` | `net.${string}`
type AttributeNames = NextAttributeNames | OTELAttributeNames

/**
 * We use this map to propagate attributes from nested spans to the top span.
 *
 * The store and the span id counter must live on `globalThis` via
 * `Symbol.for` keys so they are singletons across the CJS and ESM copies of
 * this module. `rootSpanIdKey` already resolves to a shared symbol (OTEL's
 * `createContextKey` delegates to `Symbol.for`), so without these singletons
 * each module realm would observe the same spanId through the OTEL context
 * but look it up in its own empty Map, producing false-positive
 * "Unexpected root span type" warnings when build templates loaded via a
 * different module system (e.g. metadata resolution) inspect the root span.
 * See #91831.
 */
const rootSpanAttributesStoreKey = Symbol.for('next.rootSpanAttributesStore')
const rootSpanIdCounterKey = Symbol.for('next.tracerSpanIdCounter')
type TracerGlobals = typeof globalThis & {
  [rootSpanAttributesStoreKey]?: Map<
    number,
    Map<AttributeNames, AttributeValue | undefined>
  >
  [rootSpanIdCounterKey]?: { value: number }
}
const tracerGlobals = globalThis as TracerGlobals
const rootSpanAttributesStore =
  tracerGlobals[rootSpanAttributesStoreKey] ??
  (tracerGlobals[rootSpanAttributesStoreKey] = new Map())
const rootSpanIdCounter =
  tracerGlobals[rootSpanIdCounterKey] ??
  (tracerGlobals[rootSpanIdCounterKey] = { value: 0 })
const rootSpanIdKey = api.createContextKey('next.rootSpanId')
const getSpanId = () => rootSpanIdCounter.value++

function getRootSpanId(ctx: Context): number | undefined {
  const spanId = ctx.getValue(rootSpanIdKey)
  if (typeof spanId === 'number') return spanId
  // Without a registered context manager, OTel context never propagates.
  return getLocalSpanRecorder()?.getActiveRootSpanId()
}

export interface ClientTraceDataEntry {
  key: string
  value: string
}

export interface TraceContextHeaders {
  traceparent: string
  tracestate?: string
}

const clientTraceDataSetter: TextMapSetter<ClientTraceDataEntry[]> = {
  set(carrier, key, value) {
    carrier.push({
      key,
      value,
    })
  },
}

class NextTracerImpl implements NextTracer {
  /**
   * Returns an instance to the trace with configured name.
   * Since wrap / trace can be defined in any place prior to actual trace subscriber initialization,
   * This should be lazily evaluated.
   */
  private getTracerInstance(): Tracer {
    return trace.getTracer('next.js', process.env.__NEXT_VERSION)
  }

  public isOpenTelemetryEnabled(): boolean {
    const activeSpan = trace.getSpan(context.active())
    if (activeSpan?.isRecording()) {
      return true
    }

    const tracerProvider = trace.getTracerProvider() as {
      getDelegate?: () => { constructor?: { name?: string } } | undefined
    }

    if (!('getDelegate' in tracerProvider)) {
      return true
    }

    return (
      tracerProvider.getDelegate?.()?.constructor?.name !== 'NoopTracerProvider'
    )
  }

  public getContext(): ContextAPI {
    return context
  }

  public getTracePropagationData(): ClientTraceDataEntry[] {
    const activeContext = context.active()
    const entries: ClientTraceDataEntry[] = []
    propagation.inject(activeContext, entries, clientTraceDataSetter)
    return entries
  }

  public getTraceContextHeaders(): TraceContextHeaders | undefined {
    const activeContext = context.active()
    if (
      !trace.getSpanContext(activeContext) ||
      !this.isOpenTelemetryEnabled()
    ) {
      return undefined
    }

    const carrier: Record<string, string> = {}
    propagation.inject(activeContext, carrier)

    const { traceparent, tracestate } = carrier
    if (!traceparent) {
      return undefined
    }
    return { traceparent, tracestate }
  }

  public hasActiveSpanContext(): boolean {
    const spanContext = trace.getSpanContext(context.active())
    return Boolean(spanContext && trace.isSpanContextValid(spanContext))
  }

  public getActiveScopeSpan(): Span | undefined {
    return (
      getLocalSpanRecorder()?.getLocalParentSpan(
        trace.getSpanContext(context.active())
      ) ?? trace.getSpan(context.active())
    )
  }

  public withPropagatedContext<T, C>(
    carrier: C,
    fn: () => T,
    getter?: TextMapGetter<C>,
    force = false
  ): T {
    const activeContext = context.active()

    if (
      !NEXT_OTEL_PERFORMANCE_PREFIX &&
      !this.isOpenTelemetryEnabled() &&
      !trace.getSpanContext(activeContext)
    ) {
      return fn()
    }

    if (force) {
      const remoteContext = propagation.extract(ROOT_CONTEXT, carrier, getter)

      if (trace.getSpanContext(remoteContext)) {
        return context.with(remoteContext, fn)
      }

      // Preserve the current active span while still merging any extracted
      // baggage/context values from the carrier.
      const mergedContext = propagation.extract(activeContext, carrier, getter)
      return context.with(mergedContext, fn)
    }

    if (trace.getSpanContext(activeContext)) {
      // Active span is already set, too late to propagate.
      return fn()
    }

    const remoteContext = propagation.extract(activeContext, carrier, getter)
    return context.with(remoteContext, fn)
  }

  // Trace, wrap implementation is inspired by datadog trace implementation
  // (https://datadoghq.dev/dd-trace-js/interfaces/tracer.html#trace).
  public trace<T>(
    type: SpanTypes,
    fn: (span?: Span, done?: (error?: Error) => any) => Promise<T>
  ): Promise<T>
  public trace<T>(
    type: SpanTypes,
    fn: (span?: Span, done?: (error?: Error) => any) => T
  ): T
  public trace<T>(
    type: SpanTypes,
    options: TracerSpanOptions,
    fn: (span?: Span, done?: (error?: Error) => any) => Promise<T>
  ): Promise<T>
  public trace<T>(
    type: SpanTypes,
    options: TracerSpanOptions,
    fn: (span?: Span, done?: (error?: Error) => any) => T
  ): T
  public trace<T>(...args: Array<any>) {
    const [type, fnOrOptions, fnOrEmpty] = args
    const tracingEnabled =
      Boolean(NEXT_OTEL_PERFORMANCE_PREFIX) || this.isOpenTelemetryEnabled()
    const localSpanRecorder = getLocalSpanRecorder()
    const localSpanRecordingEnabled =
      localSpanRecorder?.isLocalSpanRecordingEnabled() ?? false
    const localSpanSinkActive =
      localSpanRecorder?.isLocalSpanSinkActive() ?? false

    if (!tracingEnabled && !localSpanRecordingEnabled) {
      return typeof fnOrOptions === 'function' ? fnOrOptions() : fnOrEmpty()
    }

    // coerce options form overload
    const {
      fn,
      options,
    }: {
      fn: (span?: Span, done?: (error?: Error) => any) => T | Promise<T>
      options: TracerSpanOptions
    } =
      typeof fnOrOptions === 'function'
        ? {
            fn: fnOrOptions,
            options: {},
          }
        : {
            fn: fnOrEmpty,
            options: { ...fnOrOptions },
          }

    const spanName = options.spanName ?? type

    const parentSpan = options.parentSpan ?? this.getActiveScopeSpan()
    const isolatedParentSpan =
      parentSpan && localSpanRecorder?.isOpenTelemetryIsolatedSpan(parentSpan)
        ? parentSpan
        : undefined
    const shouldDelegateSpan =
      !localSpanSinkActive &&
      !isolatedParentSpan &&
      (NextVanillaSpanAllowlist.has(type) ||
        process.env.NEXT_OTEL_VERBOSE === '1')
    const shouldTraceSpan = shouldDelegateSpan || localSpanRecordingEnabled

    if (!shouldTraceSpan || options.hideSpan) {
      return fn()
    }

    // Local-only parentage must not change the public SDK context.
    const spanContext =
      !isolatedParentSpan && options.parentSpan
        ? this.getSpanContext(options.parentSpan)
        : context.active()

    // Check if there's already a root span in the store for this trace
    // We are intentionally not checking whether there is an active context
    // from outside of nextjs to ensure that we can provide the same level
    // of telemetry when using a custom server
    const existingRootSpanId = getRootSpanId(spanContext)
    // Root attributes (next.route) belong to the request span, even under an
    // outer span such as NextServer.getRequestHandler.
    const isRootSpan =
      type === BaseServerSpan.handleRequest ||
      existingRootSpanId === undefined ||
      !rootSpanAttributesStore.has(existingRootSpanId)

    const spanId = getSpanId()
    const rootSpanId = isRootSpan ? spanId : existingRootSpanId

    options.attributes = {
      'next.span_category': 'nextjs',
      'next.span_name': spanName,
      'next.span_type': type,
      ...options.attributes,
    }

    return context.with(spanContext.setValue(rootSpanIdKey, rootSpanId), () =>
      this.runWithActiveSpan(
        spanName,
        options,
        spanContext,
        tracingEnabled && shouldDelegateSpan,
        localSpanRecordingEnabled,
        parentSpan,
        isolatedParentSpan !== undefined || localSpanSinkActive,
        rootSpanId,
        (span: Span) => {
          let startTime: number | undefined
          if (
            NEXT_OTEL_PERFORMANCE_PREFIX &&
            type &&
            LogSpanAllowList.has(type)
          ) {
            startTime =
              'performance' in globalThis && 'measure' in performance
                ? globalThis.performance.now()
                : undefined
          }

          let cleanedUp = false
          const onCleanup = () => {
            if (cleanedUp) return
            cleanedUp = true
            rootSpanAttributesStore.delete(spanId)
            if (startTime) {
              performance.measure(
                `${NEXT_OTEL_PERFORMANCE_PREFIX}:next-${(
                  type.split('.').pop() || ''
                ).replace(
                  /[A-Z]/g,
                  (match: string) => '-' + match.toLowerCase()
                )}`,
                {
                  start: startTime,
                  end: performance.now(),
                }
              )
            }
          }

          if (isRootSpan) {
            rootSpanAttributesStore.set(
              spanId,
              new Map(
                Object.entries(options.attributes ?? {}) as [
                  AttributeNames,
                  AttributeValue | undefined,
                ][]
              )
            )
          }
          if (fn.length > 1) {
            try {
              return fn(span, (err) => {
                if (err) {
                  closeSpanWithError(span, err, options.endTime)
                } else {
                  span.end(options.endTime)
                }
              })
            } catch (err: any) {
              closeSpanWithError(span, err, options.endTime)
              throw err
            } finally {
              onCleanup()
            }
          }

          try {
            const result = fn(span)
            if (isThenable(result)) {
              // If there's error make sure it throws
              return result
                .then((res) => {
                  span.end(options.endTime)
                  // Need to pass down the promise result,
                  // it could be react stream response with error { error, stream }
                  return res
                })
                .catch((err) => {
                  closeSpanWithError(span, err, options.endTime)
                  throw err
                })
                .finally(onCleanup)
            } else {
              span.end(options.endTime)
              onCleanup()
            }

            return result
          } catch (err: any) {
            closeSpanWithError(span, err, options.endTime)
            onCleanup()
            throw err
          }
        }
      )
    )
  }

  private runWithActiveSpan<T>(
    spanName: string,
    options: TracerSpanOptions,
    parentContext: Context,
    tracingEnabled: boolean,
    localSpanRecordingEnabled: boolean,
    parentSpan: Span | undefined,
    isolateOpenTelemetry: boolean,
    rootSpanId: number,
    fn: (span: Span) => T
  ): T {
    if (tracingEnabled) {
      return this.getTracerInstance().startActiveSpan(
        spanName,
        options,
        (span: Span) => {
          if (!localSpanRecordingEnabled) return fn(span)
          const localSpan = this.createLocalRecordingSpan(
            spanName,
            options,
            parentContext,
            span,
            parentSpan,
            isolateOpenTelemetry
          )
          return getLocalSpanRecorder()!.withLocalSpan(
            localSpan,
            () => fn(localSpan),
            trace.getSpanContext(context.active()),
            rootSpanId
          )
        }
      )
    }

    const span = this.createLocalRecordingSpan(
      spanName,
      options,
      parentContext,
      undefined,
      parentSpan,
      isolateOpenTelemetry
    )
    const localSpanRecorder = getLocalSpanRecorder()!
    return localSpanRecorder.withLocalSpan(
      span,
      () => fn(span),
      trace.getSpanContext(context.active()),
      rootSpanId
    )
  }

  private createLocalRecordingSpan(
    name: string,
    options: TracerSpanOptions,
    parentContext: Context,
    delegateSpan?: Span,
    parentSpan?: Span,
    isolateOpenTelemetry = false
  ): Span {
    const parentSpanContext =
      parentSpan?.spanContext() ?? trace.getSpanContext(parentContext)
    const delegateSpanContext = delegateSpan?.spanContext()

    return getLocalSpanRecorder()!.createLocalSpan({
      name,
      attributes: options.attributes,
      links: options.links,
      startTime: options.startTime,
      delegateSpan,
      publicParentSpan: trace.getSpan(parentContext),
      traceId: delegateSpanContext?.traceId ?? parentSpanContext?.traceId,
      spanId: delegateSpanContext?.spanId,
      parentSpanId: parentSpanContext?.spanId,
      isolateOpenTelemetry,
    })
  }

  public wrap<T = (...args: Array<any>) => any>(type: SpanTypes, fn: T): T
  public wrap<T = (...args: Array<any>) => any>(
    type: SpanTypes,
    options: TracerSpanOptions,
    fn: T
  ): T
  public wrap<T = (...args: Array<any>) => any>(
    type: SpanTypes,
    options: (...args: any[]) => TracerSpanOptions,
    fn: T
  ): T
  public wrap(...args: Array<any>) {
    const tracer = this
    const [name, options, fn] =
      args.length === 3 ? args : [args[0], {}, args[1]]

    if (
      !NextVanillaSpanAllowlist.has(name) &&
      process.env.NEXT_OTEL_VERBOSE !== '1' &&
      !process.env.__NEXT_DEV_SERVER
    ) {
      return fn
    }

    return function (this: any) {
      let optionsObj = options
      if (typeof optionsObj === 'function' && typeof fn === 'function') {
        optionsObj = optionsObj.apply(this, arguments)
      }

      const lastArgId = arguments.length - 1
      const cb = arguments[lastArgId]

      if (typeof cb === 'function') {
        const scopeBoundCb = tracer.getContext().bind(context.active(), cb)
        return tracer.trace(name, optionsObj, (_span, done) => {
          arguments[lastArgId] = function (err: any) {
            done?.(err)
            return scopeBoundCb.apply(this, arguments)
          }

          return fn.apply(this, arguments)
        })
      } else {
        return tracer.trace(name, optionsObj, () => fn.apply(this, arguments))
      }
    }
  }

  public startSpan(type: SpanTypes): Span
  public startSpan(type: SpanTypes, options: TracerSpanOptions): Span
  public startSpan(...args: Array<any>): Span {
    const [type, passedOptions]: [string, TracerSpanOptions | undefined] =
      // TODO(as-any): pre-existing cast, not yet reviewed
      // eslint-disable-next-line @next/internal/no-as-any
      args as any
    const options: TracerSpanOptions = passedOptions
      ? {
          ...passedOptions,
          attributes: {
            'next.span_category': 'nextjs',
            ...passedOptions.attributes,
          },
        }
      : { attributes: { 'next.span_category': 'nextjs' } }

    const localSpanRecorder = getLocalSpanRecorder()
    const parentSpan = options.parentSpan ?? this.getActiveScopeSpan()
    const isolatedParentSpan =
      parentSpan && localSpanRecorder?.isOpenTelemetryIsolatedSpan(parentSpan)
        ? parentSpan
        : undefined
    const parentContext =
      !isolatedParentSpan && options.parentSpan
        ? this.getSpanContext(options.parentSpan)
        : context.active()
    const localSpanRecordingEnabled =
      localSpanRecorder?.isLocalSpanRecordingEnabled() ?? false
    const localSpanSinkActive =
      localSpanRecorder?.isLocalSpanSinkActive() ?? false

    if (!localSpanRecordingEnabled) {
      return this.getTracerInstance().startSpan(type, options, parentContext)
    }

    const delegateSpan =
      !localSpanSinkActive &&
      !isolatedParentSpan &&
      this.isOpenTelemetryEnabled()
        ? this.getTracerInstance().startSpan(type, options, parentContext)
        : undefined

    return this.createLocalRecordingSpan(
      type,
      options,
      parentContext,
      delegateSpan,
      parentSpan,
      isolatedParentSpan !== undefined || localSpanSinkActive
    )
  }

  private getSpanContext(parentSpan: Span) {
    const recorder = getLocalSpanRecorder()
    const publicSpan = recorder?.isLocalRecordingSpan(parentSpan)
      ? recorder.getOpenTelemetrySpan(parentSpan)
      : parentSpan
    return publicSpan
      ? trace.setSpan(context.active(), publicSpan)
      : trace.deleteSpan(context.active())
  }

  public getRootSpanAttributes() {
    const spanId = getRootSpanId(context.active())
    return spanId === undefined
      ? undefined
      : rootSpanAttributesStore.get(spanId)
  }

  public setRootSpanAttribute(key: AttributeNames, value: AttributeValue) {
    const spanId = getRootSpanId(context.active())
    const attributes =
      spanId === undefined ? undefined : rootSpanAttributesStore.get(spanId)
    if (attributes && !attributes.has(key)) {
      attributes.set(key, value)
    }

    if (process.env.__NEXT_DEV_SERVER) {
      const localSpan = getLocalSpanRecorder()?.getActiveLocalSpan()
      if (localSpan) {
        localSpan.setAttribute(key, value)
      }
    }
  }

  public withSpan<T>(span: Span, fn: () => T): T {
    const recorder = getLocalSpanRecorder()
    if (recorder?.isLocalRecordingSpan(span)) {
      const publicContext = recorder.isOpenTelemetryIsolatedSpan(span)
        ? context.active()
        : this.getSpanContext(span)
      return context.with(publicContext, () =>
        recorder.withLocalSpan(span, fn, trace.getSpanContext(publicContext))
      )
    }
    return context.with(trace.setSpan(context.active(), span), fn)
  }
}

const getTracer = (() => {
  const tracer = new NextTracerImpl()

  return () => tracer
})()

export { getTracer, SpanStatusCode, SpanKind }
export type { NextTracer, Span, SpanOptions, ContextAPI, TracerSpanOptions }
