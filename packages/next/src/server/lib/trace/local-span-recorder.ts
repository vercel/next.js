import type {
  AttributeValue,
  Context,
  Span,
  SpanContext,
  SpanOptions,
} from 'next/dist/compiled/@opentelemetry/api'
import {
  isLocalSpanRecordingEnabled,
  isLocalSpanSinkActive,
  type SpanStoreAttributes,
  type SpanStoreEvent,
  type SpanStoreLink,
  type SpanStoreRecord,
} from './span-store'
import {
  captureOpenTelemetrySpanRecorder,
  captureRequestSpanRecorder,
} from './request-insights-span-recorder'
import { setRegisteredLocalSpanRecorder } from './local-span-recorder-registry'
import {
  SPAN_STATUS_ERROR,
  cleanSpanStoreAttributes,
  getSpanStoreLinks,
  normalizeTraceAttributes,
} from './span-attributes'
import { nextLocalSpanId, SPAN_ID_HEX_LENGTH } from './local-span-ids'
import { api, getTracerInstance } from './otel-api'
import { getOrCreateGlobalAsyncLocalStorage } from '../../app-render/async-local-storage'
import { getTimestamp, toHrTime } from './utils'
import { AppRenderSpan } from './constants'
import type { TraceSpanSource } from '../../../trace/trace'
import { recordSpanError } from './tracer'
import type { RequestInsightSpanCategory } from '../../../shared/lib/request-insights'
import type {
  ReportingSpan,
  ReportingSpanContext,
} from './local-span-replay.node'

export { isLocalSpanRecordingEnabled } from './span-store'

function epochNanoseconds(time?: Parameters<Span['end']>[0]): bigint {
  if (Array.isArray(time))
    return BigInt(time[0]) * BigInt(1_000_000_000) + BigInt(time[1])
  const ms = getTimestamp(time)
  return (
    BigInt(Math.trunc(ms)) * BigInt(1_000_000) +
    BigInt(Math.trunc((ms - Math.trunc(ms)) * 1_000_000))
  )
}

const TRACE_ID_HEX_LENGTH = 32

export type LocalSpanOptions = {
  name: string
  attributes?: Record<string, unknown>
  parent?: Span | null
  links?: SpanOptions['links']
  /** Public OTel timestamp (epoch/relative milliseconds, Date or HrTime). */
  startTime?: SpanOptions['startTime']
  endTime?: Parameters<Span['end']>[0]
  traceId?: string
  spanId?: string
  parentSpanId?: string
  delegateSpan?: Span
  /** Starts the delegate; `name` defaults to the local name, `context` to the active one. */
  openTelemetry?: { name?: string; options: SpanOptions; context?: Context }
  publicParentSpan?: Span
  isolateOpenTelemetry?: boolean
  clock?: { start: bigint; end(time?: Parameters<Span['end']>[0]): bigint }
  onError?: (span: LocalRecordingSpan, error: unknown) => void
  reportToOtel?: boolean
  reporting?: {
    id: number
    parentId?: number
    attributes?: SpanStoreAttributes
  }
  reportingRoot?: boolean
}

// Delivery consumes the capture synchronously, before payloads are released.
export { createLocalSpanId, reparentLocalSpans } from './local-span-ids'

export type LocalSpanDelivery = (span: LocalRecordingSpan, end: bigint) => void

type TraceExistingLocalSpanOptions = {
  span: LocalRecordingSpan
}

let spanReplay: typeof import('./local-span-replay.node') | undefined
function getReplay() {
  if (process.env.NEXT_RUNTIME === 'edge') {
    return undefined
  } else {
    return (spanReplay ??=
      require('./local-span-replay.node') as typeof import('./local-span-replay.node'))
  }
}

let nextReportingId = 0

let lastLocalTraceId = 0

/** Shared recording with delivery selected by the caller. */
export function createRecordingSpan(
  options: LocalSpanOptions,
  recordSpans: LocalSpanDelivery
): LocalRecordingSpan {
  let delegateSpan = options.delegateSpan
  if (!delegateSpan && options.openTelemetry) {
    delegateSpan = getTracerInstance().startSpan(
      options.openTelemetry.name ?? options.name,
      options.openTelemetry.options,
      options.openTelemetry.context
    )
  }
  const span = new LocalRecordingSpan({ ...options, delegateSpan }, recordSpans)
  if (options.reportToOtel && process.env.NEXT_RUNTIME !== 'edge') {
    span.startReporting(
      options.reporting,
      options.reportingRoot,
      options.endTime !== undefined
    )
  }
  if (options.endTime !== undefined) span.end(options.endTime)
  return span
}

type RequestSpanOptions = Omit<
  LocalSpanOptions,
  | 'attributes'
  | 'clock'
  | 'onError'
  | 'reportToOtel'
  | 'reporting'
  | 'reportingRoot'
> & {
  attributes?: Partial<Record<string, AttributeValue | undefined>>
}

export function createLocalSpan(
  options: RequestSpanOptions
): LocalRecordingSpan {
  return createRecordingSpan(
    { ...options, isolateOpenTelemetry: options.isolateOpenTelemetry ?? false },
    captureRequestSpanRecorder()
  )
}

export function getActiveLocalSpan(): Span | undefined {
  return getLocalSpanAsyncStorage().getStore()?.span
}

export function getActiveRootSpanId(): number | undefined {
  return getLocalSpanAsyncStorage().getStore()?.rootSpanId
}

export function getLocalScopeParent(): Span | undefined {
  const store = getLocalSpanAsyncStorage().getStore()
  return store?.inheritParent ? store.span : undefined
}

export function getLocalParentSpan(
  publicContext: SpanContext | undefined
): Span | undefined {
  const store = getLocalSpanAsyncStorage().getStore()
  if (!store || !store.inheritParent) return undefined
  if (isOpenTelemetryIsolatedSpan(store.span)) return store.span

  // An SDK span opened inside this local scope is the nearer parent.
  if (
    publicContext?.traceId === store.publicContext?.traceId &&
    publicContext?.spanId === store.publicContext?.spanId
  ) {
    return store.span
  }
  return undefined
}

export function getOpenTelemetrySpan(span: Span): Span | undefined {
  return span instanceof LocalRecordingSpan ? span.getOpenTelemetrySpan() : span
}

export function isLocalRecordingSpan(span: Span): boolean {
  return span instanceof LocalRecordingSpan
}

export function isOpenTelemetryIsolatedSpan(span: Span): boolean {
  return span instanceof LocalRecordingSpan && span.isOpenTelemetryIsolated()
}

export function withLocalSpan<T>(
  span: Span,
  fn: () => T,
  publicContext?: SpanContext,
  inheritParent = true,
  rootSpanId = getActiveRootSpanId()
): T {
  return getLocalSpanAsyncStorage().run(
    { span, publicContext, inheritParent, rootSpanId },
    fn
  )
}

/**
 * Runs `fn` with `span` as the active local span. A non-isolated span also
 * makes its OpenTelemetry span active (or clears it), so nested Next.js spans
 * export under it.
 */
export function runInLocalSpan<T>(span: Span, fn: () => T): T {
  const { context, trace } = api
  let publicContext = context.active()
  if (!isOpenTelemetryIsolatedSpan(span)) {
    const publicSpan = getOpenTelemetrySpan(span)
    publicContext = publicSpan
      ? trace.setSpan(publicContext, publicSpan)
      : trace.deleteSpan(publicContext)
  }
  return context.with(publicContext, () =>
    withLocalSpan(span, fn, trace.getSpanContext(publicContext))
  )
}

type TraceLocalSpanOptions = Omit<
  RequestSpanOptions,
  'parent' | 'delegateSpan' | 'isolateOpenTelemetry' | 'publicParentSpan'
> & {
  parentSpan?: Span | null
}

// Validation operations isolate local context from the app SDK unless they
// export a delegate or their parent isn't isolated (isolation is inherited).
// Only request callbacks inherit an active request parent and establish scope.
export function traceLocalSpan<T>(
  options: TraceLocalSpanOptions & { synchronous: true },
  fn: (span: LocalRecordingSpan) => T
): T
export function traceLocalSpan<T>(
  options: TraceLocalSpanOptions & { synchronous?: false },
  fn: (span: LocalRecordingSpan) => T | Promise<T>
): Promise<T>
export function traceLocalSpan<T>(
  { parentSpan, ...options }: TraceLocalSpanOptions & { synchronous?: boolean },
  fn: (span: LocalRecordingSpan) => T | Promise<T>
): T | Promise<T> {
  const run = () => {
    const parent = parentSpan === undefined ? getLocalScopeParent() : parentSpan
    const isolateOpenTelemetry =
      !options.openTelemetry &&
      (parent ? isOpenTelemetryIsolatedSpan(parent) : true)
    const span = createLocalSpan({
      ...options,
      parent,
      isolateOpenTelemetry,
      publicParentSpan: isolateOpenTelemetry
        ? undefined
        : api.trace.getSpan(api.context.active()),
    })
    const execute = () => runInLocalSpan(span, () => fn(span))
    return options.synchronous
      ? recordSpan({ span, synchronous: true }, execute)
      : recordSpan({ span }, execute)
  }
  // Preserve the asynchronous default, including errors during creation.
  return options.synchronous ? run() : (async () => run())()
}

export type LocalSpanRecorder = {
  captureOpenTelemetrySpanRecorder: typeof captureOpenTelemetrySpanRecorder
  createLocalSpan: typeof createLocalSpan
  getActiveLocalSpan: typeof getActiveLocalSpan
  getActiveRootSpanId: typeof getActiveRootSpanId
  getLocalParentSpan: typeof getLocalParentSpan
  getOpenTelemetrySpan: typeof getOpenTelemetrySpan
  isLocalRecordingSpan: typeof isLocalRecordingSpan
  isOpenTelemetryIsolatedSpan: typeof isOpenTelemetryIsolatedSpan
  isLocalSpanRecordingEnabled: typeof isLocalSpanRecordingEnabled
  isLocalSpanSinkActive: typeof isLocalSpanSinkActive
  sinkOnly: boolean
  runInLocalSpan: typeof runInLocalSpan
  traceLocalSpan: typeof traceLocalSpan
  withLocalSpan: typeof withLocalSpan
}

export function registerLocalSpanRecorder({
  sinkOnly = false,
}: { sinkOnly?: boolean } = {}): void {
  setRegisteredLocalSpanRecorder({
    captureOpenTelemetrySpanRecorder,
    createLocalSpan,
    getActiveLocalSpan,
    getActiveRootSpanId,
    getLocalParentSpan,
    getOpenTelemetrySpan,
    isLocalRecordingSpan,
    isOpenTelemetryIsolatedSpan,
    isLocalSpanRecordingEnabled: sinkOnly
      ? isLocalSpanSinkActive
      : isLocalSpanRecordingEnabled,
    isLocalSpanSinkActive,
    sinkOnly,
    runInLocalSpan,
    traceLocalSpan,
    withLocalSpan,
  })
}

export function recordSpan<T>(
  options: TraceExistingLocalSpanOptions & {
    synchronous: true
    scope?: boolean
  },
  fn: (span: LocalRecordingSpan) => T
): T
export function recordSpan<T>(
  options: TraceExistingLocalSpanOptions & {
    synchronous?: false
    scope?: boolean
  },
  fn: (span: LocalRecordingSpan) => T | Promise<T>
): Promise<T>
export function recordSpan<T>(
  options: TraceExistingLocalSpanOptions & {
    synchronous?: boolean
    scope?: boolean
  },
  fn: (span: LocalRecordingSpan) => T | Promise<T>
): T | Promise<T> {
  const synchronous = options.synchronous ?? false
  const run = () => {
    const span = options.span
    const fail = (err: unknown): never => {
      span.recordError(err)
      throw err
    }

    const execute = () => {
      let pending: Promise<T> | undefined
      try {
        const result = fn(span)
        if (synchronous) return result
        pending = Promise.resolve(result)
          .catch(fail)
          .finally(() => span.end())
        return pending
      } catch (err) {
        return fail(err)
      } finally {
        if (!pending) span.end()
      }
    }
    if (options.scope) {
      const { context, ROOT_CONTEXT } = api
      return context.with(ROOT_CONTEXT, () =>
        withLocalSpan(span, execute, undefined, false)
      )
    }
    return execute()
  }

  return synchronous ? run() : (async () => run())()
}

function getLocalSpanAsyncStorage() {
  return getOrCreateGlobalAsyncLocalStorage<{
    span: Span
    publicContext: SpanContext | undefined
    inheritParent: boolean
    // Mirrors the tracer's OTel root span key, which is lost without a context manager.
    rootSpanId: number | undefined
  }>('local-span-storage')
}

export class LocalRecordingSpan implements Span {
  public name: string
  // Legacy .next/trace identity; a field rather than a WeakMap, which cost
  // ~0.2us per build span.
  public traceSource: TraceSpanSource | undefined = undefined
  private nameUpdated = false
  private reportingSpan?: ReportingSpan
  private reportingContext?: ReportingSpanContext
  private readonly parentReportingContext?: ReportingSpanContext

  public attributes: Record<string, unknown>
  private events: SpanStoreEvent[]
  private spanContextValue?: SpanContext
  private readonly identity: {
    traceId: string | number
    spanId: string | number
  }
  private readonly openTelemetryIsolated: boolean
  private delegateSpan?: Span
  private openTelemetrySpan: Span | undefined
  private readonly openTelemetrySpanContext: SpanContext | undefined
  private links?: SpanStoreLink[]
  private readonly parentSpanId?: string | number
  private recordSpans: LocalSpanDelivery | undefined
  private readonly startTime: number
  private clock?: LocalSpanOptions['clock']
  private onError?: LocalSpanOptions['onError']
  private status: Parameters<Span['setStatus']>[0] | undefined
  private exception: SpanStoreRecord['error']
  private ended: boolean

  constructor(
    {
      name,
      attributes,
      parent,
      links,
      startTime,
      clock,
      onError,
      delegateSpan,
      publicParentSpan,
      traceId,
      spanId,
      parentSpanId,
      isolateOpenTelemetry = true,
    }: LocalSpanOptions,
    recordSpans: LocalSpanDelivery
  ) {
    const parentIdentity =
      parent instanceof LocalRecordingSpan
        ? parent.identity
        : parent?.spanContext()
    const delegateContext = delegateSpan?.spanContext()
    this.identity = {
      traceId:
        delegateContext?.traceId ??
        traceId ??
        parentIdentity?.traceId ??
        ++lastLocalTraceId,
      spanId: delegateContext?.spanId ?? spanId ?? nextLocalSpanId(),
    }
    this.name = name
    this.clock = clock
    this.onError = onError
    this.parentReportingContext =
      parent instanceof LocalRecordingSpan
        ? parent.getReportingContext()
        : undefined
    this.attributes = { ...attributes }
    this.events = []
    this.delegateSpan = delegateSpan
    this.openTelemetrySpan = delegateSpan ?? publicParentSpan
    this.openTelemetrySpanContext = this.openTelemetrySpan?.spanContext()
    this.openTelemetryIsolated = isolateOpenTelemetry
    this.spanContextValue = delegateContext
    this.links = getSpanStoreLinks(links)
    this.parentSpanId = parentSpanId ?? parentIdentity?.spanId
    // Delivery is bound by the caller before entering the recorder.
    this.recordSpans = recordSpans
    this.startTime = getTimestamp(startTime)
    this.exception = undefined
    this.ended = false
  }

  getReportingContext(): ReportingSpanContext | undefined {
    return this.reportingContext ?? this.parentReportingContext
  }

  retainReportingContext(): void {
    if (this.reportingContext) {
      getReplay()!.retainSpanContext(this.reportingContext)
    }
  }

  startReporting(
    identity?: LocalSpanOptions['reporting'],
    root = false,
    completed = false
  ): void {
    const replay = getReplay()!
    this.reportingSpan = replay.startSpan(
      {
        id: identity?.id ?? --nextReportingId,
        parentId: this.parentReportingContext?.id ?? identity?.parentId,
        parent: this.parentReportingContext,
        name: this.name,
        start: this.clock?.start ?? epochNanoseconds(this.startTime),
        attributes:
          identity?.attributes ??
          normalizeTraceAttributes(this.attributes, true),
        links: this.links?.map(({ traceId, spanId, attributes }) => ({
          context: { traceId, spanId, traceFlags: 0 },
          attributes,
        })),
      },
      root
    )
    this.reportingContext = this.reportingSpan?.reference
    if (!completed) replay.flushReporting()
  }

  private updateDelegate(update: (span: Span) => void): void {
    if (this.delegateSpan) update(this.delegateSpan)
  }

  addDelivery(deliver: LocalSpanDelivery): void {
    const previous = this.recordSpans
    this.recordSpans = (span, end) => {
      try {
        previous?.(span, end)
      } finally {
        deliver(span, end)
      }
    }
  }

  spanContext(): ReturnType<Span['spanContext']> {
    return (this.spanContextValue ??= {
      traceId:
        typeof this.identity.traceId === 'number'
          ? this.identity.traceId
              .toString(16)
              .padStart(TRACE_ID_HEX_LENGTH, '0')
          : this.identity.traceId,
      spanId:
        typeof this.identity.spanId === 'number'
          ? this.identity.spanId.toString(16).padStart(SPAN_ID_HEX_LENGTH, '0')
          : this.identity.spanId,
      traceFlags: 0,
    })
  }

  isOpenTelemetryIsolated(): boolean {
    return this.openTelemetryIsolated
  }

  getOpenTelemetrySpan(): Span | undefined {
    const context =
      this.reportingSpan?.reference.context ?? this.openTelemetrySpanContext
    return (
      this.reportingSpan?.span ??
      this.openTelemetrySpan ??
      (context ? api.trace.wrapSpanContext(context) : undefined)
    )
  }

  setAttribute(key: string, value: AttributeValue): this {
    if (this.ended) {
      return this
    }

    this.attributes[key] = value
    this.updateDelegate((span) => span.setAttribute(key, value))
    return this
  }

  setAttributes(attributes: Parameters<Span['setAttributes']>[0]): this {
    if (this.ended) {
      return this
    }

    for (const key of Object.keys(attributes)) {
      if (attributes[key] !== undefined) this.attributes[key] = attributes[key]
    }
    this.updateDelegate((span) => span.setAttributes(attributes))
    return this
  }

  addEvent(
    name: string,
    attributesOrStartTime?: Parameters<Span['addEvent']>[1],
    startTime?: Parameters<Span['addEvent']>[2]
  ): this {
    if (this.ended) {
      return this
    }

    const eventTime =
      startTime === undefined && isTimestampInput(attributesOrStartTime)
        ? attributesOrStartTime
        : startTime
    this.events.push({
      name,
      timestamp: getTimestamp(eventTime),
      attributes: isSpanStoreAttributes(attributesOrStartTime)
        ? cleanSpanStoreAttributes(attributesOrStartTime)
        : undefined,
    })
    this.updateDelegate((span) =>
      span.addEvent(name, attributesOrStartTime, startTime)
    )
    return this
  }

  setStatus(status: Parameters<Span['setStatus']>[0]): this {
    if (this.ended) {
      return this
    }

    this.status = { code: status.code, message: status.message }
    this.updateDelegate((span) => span.setStatus(status))
    return this
  }

  updateName(name: string): this {
    if (this.ended) {
      return this
    }

    this.name = name
    this.nameUpdated = true
    this.updateDelegate((span) => span.updateName(name))
    return this
  }

  end(endTime?: Parameters<Span['end']>[0]): void {
    if (this.ended) return
    this.ended = true
    try {
      const end = this.clock?.end(endTime) ?? epochNanoseconds(endTime)
      try {
        if (!this.reportingSpan)
          this.delegateSpan?.end(this.clock ? toHrTime(end) : endTime)
      } finally {
        this.record(end)
      }
    } finally {
      this.releaseReferences()
    }
  }

  recordError(error: unknown): void {
    try {
      if (this.onError) this.onError(this, error)
      else recordSpanError(this, error as Error)
    } catch {
      // A throwing getter on the error must not replace the error the caller
      // rethrows.
      this.setStatus({ code: SPAN_STATUS_ERROR })
    }
  }

  isRecording(): boolean {
    return !this.ended
  }

  recordException(
    exception: Parameters<Span['recordException']>[0],
    time?: Parameters<Span['recordException']>[1]
  ): void {
    if (this.ended) {
      return
    }

    this.exception = getSpanStoreException(exception)
    const attributes = cleanSpanStoreAttributes({
      'exception.type': this.exception?.type,
      'exception.message': this.exception?.message,
    })
    this.events.push({
      name: 'exception',
      timestamp: getTimestamp(time),
      attributes: Object.keys(attributes).length ? attributes : undefined,
    })
    this.updateDelegate((span) => span.recordException(exception, time))
  }

  toSpanStoreRecord(
    end: bigint,
    attributes: SpanStoreAttributes = normalizeTraceAttributes(
      this.attributes,
      true
    )
  ): SpanStoreRecord {
    const startTime = this.startTime
    const start = this.clock?.start ?? epochNanoseconds(startTime)
    const recordAttributes = Object.keys(attributes).length
      ? attributes
      : undefined
    const context = this.spanContext()
    return {
      timestamp: getTimestamp(),
      name: this.name,
      category: getLocalSpanCategory(recordAttributes),
      startTime,
      durationMs: Math.max(0, Number(end - start) / 1_000_000),
      status: this.status?.code === SPAN_STATUS_ERROR ? 'error' : 'ok',
      traceId: context.traceId,
      spanId: context.spanId,
      parentSpanId:
        typeof this.parentSpanId === 'number'
          ? this.parentSpanId.toString(16).padStart(SPAN_ID_HEX_LENGTH, '0')
          : this.parentSpanId,
      route:
        getStringAttribute(recordAttributes, 'next.route') ??
        getStringAttribute(recordAttributes, 'http.route'),
      url: getStringAttribute(recordAttributes, 'http.url'),
      attributes: recordAttributes,
      links: this.links,
      events: this.events.length ? this.events : undefined,
      error: this.getRecordError(),
    }
  }

  private record(end: bigint): void {
    try {
      this.recordSpans?.(this, end)
    } finally {
      if (this.reportingSpan)
        spanReplay!.completeSpan(this.reportingSpan, {
          end,
          attributes: normalizeTraceAttributes(this.attributes),
          name: this.nameUpdated ? this.name : undefined,
          events: this.events.length ? this.events : undefined,
          status: this.status,
        })
    }
  }

  private releaseReferences(): void {
    this.name = ''
    this.attributes = {}
    this.delegateSpan = undefined
    this.reportingSpan = undefined
    this.clock = undefined
    this.onError = undefined
    this.events = []
    this.openTelemetrySpan = undefined
    this.links = undefined
    this.recordSpans = undefined
    this.status = undefined
    this.exception = undefined
  }

  private getRecordError(): SpanStoreRecord['error'] {
    return (
      this.exception ??
      (this.status?.code === SPAN_STATUS_ERROR && this.status.message
        ? { message: this.status.message }
        : undefined)
    )
  }
}

// Next.js span types that time application code.
const APPLICATION_SPAN_TYPES = new Set<string>([
  AppRenderSpan.fetch,
  'ReactServerComponents.component',
  'ReactServerComponents.await',
])

function getLocalSpanCategory(
  attributes: SpanStoreAttributes | undefined
): RequestInsightSpanCategory {
  // Public attribute, so it can only claim Next.js categories; 'opentelemetry'
  // is set by the span processor alone.
  const category = attributes?.['next.span_category']
  if (category === 'nextjs' || category === 'application') {
    return category
  }

  const spanType = attributes?.['next.span_type']
  return typeof spanType === 'string' && !APPLICATION_SPAN_TYPES.has(spanType)
    ? 'nextjs'
    : 'application'
}

function getStringAttribute(
  attributes: SpanStoreAttributes | undefined,
  key: string
): string | undefined {
  const value = attributes?.[key]
  return typeof value === 'string' ? value : undefined
}

function isSpanStoreAttributes(
  value: Parameters<Span['addEvent']>[1]
): value is SpanStoreAttributes {
  return (
    typeof value === 'object' &&
    value !== null &&
    !Array.isArray(value) &&
    !(value instanceof Date)
  )
}

function isTimestampInput(
  value: Parameters<Span['addEvent']>[1]
): value is SpanOptions['startTime'] {
  return (
    typeof value === 'number' || Array.isArray(value) || value instanceof Date
  )
}

function getSpanStoreException(
  exception: Parameters<Span['recordException']>[0]
): SpanStoreRecord['error'] {
  if (exception instanceof Error) {
    return {
      type: exception.name,
      message: exception.message,
    }
  }

  if (typeof exception === 'string') {
    return {
      message: exception,
    }
  }

  if (exception && typeof exception === 'object') {
    return {
      type: exception.constructor?.name,
      message: 'message' in exception ? String(exception.message) : undefined,
    }
  }

  return undefined
}
