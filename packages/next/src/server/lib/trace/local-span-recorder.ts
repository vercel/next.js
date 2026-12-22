import type {
  AttributeValue,
  SpanStatus,
  Span,
  SpanContext,
  SpanOptions,
  SpanStatusCode,
} from 'next/dist/compiled/@opentelemetry/api'
import {
  captureLocalSpanRecorder,
  isLocalSpanRecordingEnabled,
  isLocalSpanSinkActive,
  type SpanStoreAttributes,
  type SpanStoreEvent,
  type SpanStoreLink,
  type SpanStoreRecord,
  type LocalSpanParent,
} from './span-store'
import {
  applyRequestIdentity,
  captureRequestSpanRecorder,
  getCurrentRequestIdentity,
} from './request-insights-span-recorder'
import { setRegisteredLocalSpanRecorder } from './local-span-recorder-registry'
import type { OpenTelemetryReadableSpan } from './request-insights-otel'
import { normalizeSpanStoreAttributes } from './span-attributes'
import { api } from './otel-api'
import {
  runSpanAsync,
  Span as RecordingSpan,
} from '../../../shared/lib/trace-span'
import { getOrCreateGlobalAsyncLocalStorage } from '../../app-render/async-local-storage'
import { getTimestamp, hrTimeToMilliseconds } from './utils'
import { AppRenderSpan } from './constants'
import type { RequestInsightSpanCategory } from '../../../shared/lib/request-insights'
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
const SPAN_ID_HEX_LENGTH = 16
// The OTel status code is part of its public API.
const SPAN_STATUS_ERROR: SpanStatusCode = 2

type LocalSpanOptions = {
  name: string
  attributes?: Partial<Record<string, AttributeValue | undefined>>
  parent?: Span | null
  links?: SpanOptions['links']
  /** Public OTel timestamp (epoch/relative milliseconds, Date or HrTime). */
  startTime?: SpanOptions['startTime']
  traceId?: string
  spanId?: string
  parentSpanId?: string
  delegateSpan?: Span
  publicParentSpan?: Span
  isolateOpenTelemetry?: boolean
}

let lastLocalTraceId = 0
let lastLocalSpanId = 0

export function createLocalSpanId(excludedId?: string): string {
  let spanId: string
  do {
    spanId = (++lastLocalSpanId).toString(16).padStart(SPAN_ID_HEX_LENGTH, '0')
  } while (spanId === excludedId)
  return spanId
}

export function createLocalSpan(options: LocalSpanOptions): Span {
  return new LocalRecordingSpan(options)
}

export function getActiveLocalSpan(): Span | undefined {
  return getLocalSpanAsyncStorage().getStore()?.span
}

export function getActiveRootSpanId(): number | undefined {
  return getLocalSpanAsyncStorage().getStore()?.rootSpanId
}

export function getLocalParentSpan(
  publicContext: SpanContext | undefined
): Span | undefined {
  const store = getLocalSpanAsyncStorage().getStore()
  if (!store) return undefined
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

export function reparentLocalSpans(
  parent: LocalSpanParent,
  spans: readonly SpanStoreRecord[]
): SpanStoreRecord[] {
  const importedIds = new Map<string, string>()
  const key = (traceId: string, spanId: string) => `${traceId}:${spanId}`
  for (const span of spans) {
    if (span.traceId && span.spanId) {
      importedIds.set(
        key(span.traceId, span.spanId),
        createLocalSpanId(parent.spanId)
      )
    }
  }

  return spans.map((span) => ({
    ...span,
    traceId: parent.traceId,
    spanId:
      (span.traceId && span.spanId
        ? importedIds.get(key(span.traceId, span.spanId))
        : undefined) ?? createLocalSpanId(parent.spanId),
    parentSpanId:
      (span.traceId && span.parentSpanId
        ? importedIds.get(key(span.traceId, span.parentSpanId))
        : undefined) ?? parent.spanId,
    links: span.links?.map((link) => {
      const spanId = importedIds.get(key(link.traceId, link.spanId))
      return spanId ? { ...link, traceId: parent.traceId, spanId } : link
    }),
  }))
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
  rootSpanId = getActiveRootSpanId()
): T {
  return getLocalSpanAsyncStorage().run({ span, publicContext, rootSpanId }, fn)
}

type TraceLocalSpanOptions = Pick<
  LocalSpanOptions,
  'name' | 'attributes' | 'links' | 'startTime'
> & { parentSpan?: Span | null }

// Validation operations deliberately isolate local context from the app SDK.
export async function traceLocalSpan<T>(
  { parentSpan, ...options }: TraceLocalSpanOptions,
  fn: (span: Span) => T | Promise<T>
): Promise<T> {
  const parent = parentSpan === undefined ? getActiveLocalSpan() : parentSpan
  const span = new LocalRecordingSpan({
    ...options,
    parent,
    isolateOpenTelemetry: true,
  })
  return withLocalSpan(span, () =>
    runSpanAsync(
      () => fn(span),
      (error) => span.recordError(error),
      () => span.end()
    )
  )
}

export function captureOpenTelemetrySpanRecorder():
  | ((span: OpenTelemetryReadableSpan) => void)
  | undefined {
  const identity = getCurrentRequestIdentity()
  if (!identity.requestId) {
    return undefined
  }

  const deliver = captureLocalSpanRecorder()
  return (span) => {
    const { traceId, spanId } = span.spanContext()
    const isError = span.status.code === SPAN_STATUS_ERROR
    const record: SpanStoreRecord = {
      timestamp: getTimestamp(),
      name: span.name,
      category: 'opentelemetry',
      startTime: hrTimeToMilliseconds(span.startTime),
      durationMs: hrTimeToMilliseconds(span.duration),
      status: isError ? 'error' : 'ok',
      traceId,
      spanId,
      parentSpanId: span.parentSpanContext?.spanId ?? span.parentSpanId,
      attributes: cleanSpanStoreAttributes(span.attributes),
      events: span.events.length
        ? span.events.map((event) => ({
            name: event.name,
            timestamp: hrTimeToMilliseconds(event.time),
            attributes: cleanSpanStoreAttributes(event.attributes),
          }))
        : undefined,
      links: getSpanStoreLinks(span.links),
      error:
        isError && span.status.message
          ? { message: span.status.message }
          : undefined,
    }
    applyRequestIdentity(record, identity)
    deliver([record])
  }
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
    traceLocalSpan,
    withLocalSpan,
  })
}

function getLocalSpanAsyncStorage() {
  return getOrCreateGlobalAsyncLocalStorage<{
    span: Span
    publicContext: SpanContext | undefined
    // Mirrors the tracer's OTel root span key, which is lost without a context manager.
    rootSpanId: number | undefined
  }>('local-span-storage')
}

class LocalRecordingSpan implements Span {
  private name: string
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
  private deliver: ReturnType<typeof captureRequestSpanRecorder> | undefined
  private readonly startTime: number
  private status: SpanStatus | undefined
  private recording: RecordingSpan<AttributeValue | undefined> | undefined
  private recordedError: SpanStoreRecord['error']

  constructor({
    name,
    attributes,
    parent,
    links,
    startTime,
    delegateSpan,
    publicParentSpan,
    traceId,
    spanId,
    parentSpanId,
    isolateOpenTelemetry = false,
  }: LocalSpanOptions) {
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
      spanId: delegateContext?.spanId ?? spanId ?? ++lastLocalSpanId,
    }
    this.name = name
    this.recording = new RecordingSpan({ name, attrs: attributes })
    this.events = []
    this.delegateSpan = delegateSpan
    this.openTelemetrySpan = delegateSpan ?? publicParentSpan
    this.openTelemetrySpanContext = this.openTelemetrySpan?.spanContext()
    this.openTelemetryIsolated = isolateOpenTelemetry
    this.spanContextValue = delegateContext
    this.links = getSpanStoreLinks(links)
    this.parentSpanId = parentSpanId ?? parentIdentity?.spanId
    this.deliver = captureRequestSpanRecorder()
    this.startTime = getTimestamp(startTime)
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
    return (
      this.openTelemetrySpan ??
      (this.openTelemetrySpanContext
        ? api.trace.wrapSpanContext(this.openTelemetrySpanContext)
        : undefined)
    )
  }

  setAttribute(key: string, value: AttributeValue): this {
    const recording = this.recording
    if (!recording?.isRecording()) return this
    recording.setAttribute(key, value)
    this.delegateSpan?.setAttribute(key, value)
    return this
  }

  setAttributes(attributes: Parameters<Span['setAttributes']>[0]): this {
    const recording = this.recording
    if (!recording?.isRecording()) return this
    for (const key of Object.keys(attributes)) {
      const value = attributes[key]
      if (value !== undefined) recording.setAttribute(key, value)
    }
    this.delegateSpan?.setAttributes(attributes)
    return this
  }

  addEvent(
    name: string,
    attributesOrStartTime?: Parameters<Span['addEvent']>[1],
    startTime?: Parameters<Span['addEvent']>[2]
  ): this {
    if (!this.isRecording()) {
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
    this.delegateSpan?.addEvent(name, attributesOrStartTime, startTime)
    return this
  }

  setStatus(status: Parameters<Span['setStatus']>[0]): this {
    if (!this.isRecording()) {
      return this
    }

    this.status = { code: status.code, message: status.message }
    this.delegateSpan?.setStatus(status)
    return this
  }

  updateName(name: string): this {
    if (!this.isRecording()) {
      return this
    }

    this.name = name
    this.delegateSpan?.updateName(name)
    return this
  }

  end(endTime?: Parameters<Span['end']>[0]): void {
    const recording = this.recording
    if (!recording?.isRecording()) return
    recording.stop()
    try {
      const end = epochNanoseconds(endTime)
      try {
        this.delegateSpan?.end(endTime)
      } finally {
        this.deliver?.(this.toSpanStoreRecord(end, recording.getAttributes()))
      }
    } finally {
      this.releaseReferences()
    }
  }

  recordError(error: unknown): void {
    try {
      this.recordException(error as Error)
    } finally {
      this.setStatus({ code: SPAN_STATUS_ERROR })
    }
  }

  isRecording(): boolean {
    return this.recording?.isRecording() ?? false
  }

  recordException(
    exception: Parameters<Span['recordException']>[0],
    time?: Parameters<Span['recordException']>[1]
  ): void {
    if (!this.isRecording()) {
      return
    }

    const recordedError = getSpanStoreException(exception)
    // Reading exception details can run getters that end this span.
    if (this.isRecording()) this.recordedError = recordedError
    const attributes = cleanSpanStoreAttributes({
      'exception.type': recordedError?.type,
      'exception.message': recordedError?.message,
    })
    this.events.push({
      name: 'exception',
      timestamp: getTimestamp(time),
      attributes: Object.keys(attributes).length ? attributes : undefined,
    })
    this.delegateSpan?.recordException(exception, time)
  }

  private toSpanStoreRecord(
    end: bigint,
    spanAttributes: Readonly<Record<string, AttributeValue | undefined>>
  ): SpanStoreRecord {
    const startTime = this.startTime
    const start = epochNanoseconds(startTime)
    const attributes = normalizeSpanStoreAttributes(spanAttributes)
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

  private releaseReferences(): void {
    this.name = ''
    this.recording = undefined
    this.recordedError = undefined
    this.delegateSpan = undefined
    this.events = []
    this.openTelemetrySpan = undefined
    this.links = undefined
    this.deliver = undefined
    this.status = undefined
  }

  private getRecordError(): SpanStoreRecord['error'] {
    return (
      this.recordedError ??
      (this.status?.code === SPAN_STATUS_ERROR && this.status.message
        ? { message: this.status.message }
        : undefined)
    )
  }
}

function getSpanStoreLinks(
  links: SpanOptions['links'] | OpenTelemetryReadableSpan['links'] | undefined
): SpanStoreLink[] | undefined {
  const spanStoreLinks = links?.map((link) => ({
    traceId: link.context.traceId,
    spanId: link.context.spanId,
    attributes: cleanSpanStoreAttributes(link.attributes),
  }))

  return spanStoreLinks?.length ? spanStoreLinks : undefined
}

function cleanSpanStoreAttributes(
  attributes:
    | Record<string, AttributeValue | undefined>
    | SpanStoreAttributes
    | undefined
): SpanStoreAttributes {
  const cleanedAttributes: SpanStoreAttributes = {}
  if (attributes) {
    for (const key of Object.keys(attributes)) {
      const value = attributes[key]
      if (value !== undefined) {
        cleanedAttributes[key] = value
      }
    }
  }
  return cleanedAttributes
}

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
  return typeof spanType === 'string' && spanType !== AppRenderSpan.fetch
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
