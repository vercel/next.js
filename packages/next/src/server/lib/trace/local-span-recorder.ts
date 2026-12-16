import type {
  AttributeValue,
  Span,
  SpanContext,
  SpanOptions,
} from 'next/dist/compiled/@opentelemetry/api'
import { SpanStatusCode, trace } from 'next/dist/compiled/@opentelemetry/api'
import {
  isLocalSpanRecordingEnabled,
  isLocalSpanSinkActive,
  captureLocalSpanRecorder,
  type SpanStoreAttributes,
  type SpanStoreEvent,
  type SpanStoreLink,
  type SpanStoreRecord,
  type LocalSpanParent,
} from './span-store'
import { setRegisteredLocalSpanRecorder } from './local-span-recorder-registry'
import type { OpenTelemetryReadableSpan } from './request-insights-otel'
import { getOrCreateGlobalAsyncLocalStorage } from '../../app-render/async-local-storage'
import { AppRenderSpan } from './constants'
import type { RequestInsightSpanCategory } from '../../../shared/lib/request-insights'

export { isLocalSpanRecordingEnabled } from './span-store'

const TRACE_ID_HEX_LENGTH = 32
const SPAN_ID_HEX_LENGTH = 16

type LocalSpanAttributes = Partial<Record<string, AttributeValue | undefined>>

type LocalSpanOptions = {
  name: string
  attributes?: LocalSpanAttributes
  links?: SpanOptions['links']
  startTime?: SpanOptions['startTime']
  traceId?: string
  spanId?: string
  parentSpanId?: string
  delegateSpan?: Span
  publicParentSpan?: Span
  isolateOpenTelemetry?: boolean
}

type TraceLocalSpanOptions = Omit<
  LocalSpanOptions,
  | 'traceId'
  | 'spanId'
  | 'parentSpanId'
  | 'delegateSpan'
  | 'publicParentSpan'
  | 'isolateOpenTelemetry'
> & {
  parentSpan?: Span | null
}

let lastLocalTraceId = 0
let lastLocalSpanId = 0

function getLocalTraceId(): string {
  return (++lastLocalTraceId).toString(16).padStart(TRACE_ID_HEX_LENGTH, '0')
}

export function createLocalSpanId(excludedId?: string): string {
  let spanId: string
  do {
    spanId = (++lastLocalSpanId).toString(16).padStart(SPAN_ID_HEX_LENGTH, '0')
  } while (spanId === excludedId)
  return spanId
}

export function createLocalSpan({
  name,
  attributes,
  links,
  startTime,
  traceId,
  spanId,
  parentSpanId,
  delegateSpan,
  publicParentSpan,
  isolateOpenTelemetry,
}: LocalSpanOptions): Span {
  return new LocalRecordingSpan({
    name,
    attributes,
    links,
    startTime,
    delegateSpan,
    publicParentSpan,
    traceId: traceId ?? getLocalTraceId(),
    spanId: spanId ?? createLocalSpanId(),
    parentSpanId,
    isolateOpenTelemetry: isolateOpenTelemetry ?? false,
  })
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

/**
 * Records an async operation without replacing or exporting through the active
 * OpenTelemetry context. Nested Next.js spans remain in the local trace.
 */
export async function traceLocalSpan<T>(
  { parentSpan, ...options }: TraceLocalSpanOptions,
  fn: () => Promise<T>
): Promise<T> {
  const resolvedParentSpan =
    parentSpan === undefined ? getActiveLocalSpan() : parentSpan
  const parentSpanContext = resolvedParentSpan?.spanContext()
  const span = createLocalSpan({
    ...options,
    traceId: parentSpanContext?.traceId,
    parentSpanId: parentSpanContext?.spanId,
    isolateOpenTelemetry: true,
  })

  return withLocalSpan(span, async () => {
    try {
      return await fn()
    } catch (err) {
      span.recordException(err as Error)
      span.setStatus({ code: SpanStatusCode.ERROR })
      throw err
    } finally {
      span.end()
    }
  })
}

type RequestSpanFields = Omit<
  SpanStoreRecord,
  'timestamp' | keyof RequestIdentity
> & { url?: string }

function captureRequestSpanRecorder(
  identity = getCurrentRequestIdentity()
): (span: RequestSpanFields) => void {
  const recordSpans = captureLocalSpanRecorder()
  return ({ url, ...span }) =>
    recordSpans([
      {
        timestamp: getTimestamp(),
        ...identity,
        ...span,
        url: url ?? identity.url,
      },
    ])
}

export function captureOpenTelemetrySpanRecorder():
  | ((span: OpenTelemetryReadableSpan) => void)
  | undefined {
  const identity = getCurrentRequestIdentity()
  if (!identity.requestId) {
    return undefined
  }

  const recordSpan = captureRequestSpanRecorder(identity)
  return (span) => {
    const { traceId, spanId } = span.spanContext()
    const isError = span.status.code === SpanStatusCode.ERROR
    recordSpan({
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
    })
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

function getLocalSpanRecorderApi({
  sinkOnly,
}: {
  sinkOnly: boolean
}): LocalSpanRecorder {
  return {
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
  }
}

export function registerLocalSpanRecorder({
  sinkOnly = false,
}: {
  sinkOnly?: boolean
} = {}): void {
  setRegisteredLocalSpanRecorder(getLocalSpanRecorderApi({ sinkOnly }))
}

function getLocalSpanAsyncStorage() {
  return getOrCreateGlobalAsyncLocalStorage<{
    span: Span
    publicContext: SpanContext | undefined
    // Mirrors the tracer's OTel root span key, which is lost without a context manager.
    rootSpanId: number | undefined
  }>('local-span-storage')
}

type RequestIdentity = Pick<
  SpanStoreRecord,
  | 'requestId'
  | 'requestInsightSource'
  | 'requestInsightProxyStatus'
  | 'htmlRequestId'
  | 'url'
>

class LocalRecordingSpan implements Span {
  public name: string

  private attributes: SpanStoreAttributes
  private events: SpanStoreEvent[]
  private readonly spanContextValue: ReturnType<Span['spanContext']>
  private readonly openTelemetryIsolated: boolean
  private delegateSpan?: Span
  private openTelemetrySpan: Span | undefined
  private readonly openTelemetrySpanContext: SpanContext | undefined
  private links?: SpanStoreLink[]
  private readonly parentSpanId?: string
  private recordSpan: ReturnType<typeof captureRequestSpanRecorder> | undefined
  private readonly startTime: number
  private statusCode: number | undefined
  private statusMessage: string | undefined
  private exception:
    | {
        type?: string
        message?: string
      }
    | undefined
  private ended: boolean

  constructor({
    name,
    attributes,
    links,
    startTime,
    delegateSpan,
    publicParentSpan,
    traceId,
    spanId,
    parentSpanId,
    isolateOpenTelemetry,
  }: {
    name: string
    attributes?: LocalSpanAttributes
    links?: SpanOptions['links']
    startTime?: SpanOptions['startTime']
    delegateSpan?: Span
    publicParentSpan?: Span
    traceId: string
    spanId: string
    parentSpanId?: string
    isolateOpenTelemetry: boolean
  }) {
    this.name = name
    this.attributes = cleanSpanStoreAttributes(attributes)
    this.events = []
    this.delegateSpan = delegateSpan
    this.openTelemetrySpan = delegateSpan ?? publicParentSpan
    this.openTelemetrySpanContext = this.openTelemetrySpan?.spanContext()
    this.openTelemetryIsolated = isolateOpenTelemetry
    this.spanContextValue = delegateSpan?.spanContext() ?? {
      traceId,
      spanId,
      traceFlags: 0,
    }
    this.links = getSpanStoreLinks(links)
    this.parentSpanId = parentSpanId
    this.recordSpan = captureRequestSpanRecorder()
    this.startTime = getTimestamp(startTime)
    this.statusCode = undefined
    this.statusMessage = undefined
    this.exception = undefined
    this.ended = false
  }

  spanContext(): ReturnType<Span['spanContext']> {
    return this.spanContextValue
  }

  isOpenTelemetryIsolated(): boolean {
    return this.openTelemetryIsolated
  }

  getOpenTelemetrySpan(): Span | undefined {
    return (
      this.openTelemetrySpan ??
      (this.openTelemetrySpanContext
        ? trace.wrapSpanContext(this.openTelemetrySpanContext)
        : undefined)
    )
  }

  setAttribute(key: string, value: AttributeValue): this {
    if (this.ended) {
      return this
    }

    this.attributes[key] = value
    this.delegateSpan?.setAttribute(key, value)
    return this
  }

  setAttributes(attributes: Parameters<Span['setAttributes']>[0]): this {
    if (this.ended) {
      return this
    }

    // OpenTelemetry attributes may be undefined. Ignore them instead of
    // overwriting an existing value as Object.assign would.
    for (const key of Object.keys(attributes)) {
      const value = attributes[key]
      if (value !== undefined) {
        this.attributes[key] = value
      }
    }
    this.delegateSpan?.setAttributes(attributes)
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
    this.delegateSpan?.addEvent(name, attributesOrStartTime, startTime)
    return this
  }

  setStatus(status: Parameters<Span['setStatus']>[0]): this {
    if (this.ended) {
      return this
    }

    this.statusCode = status.code
    this.statusMessage = status.message
    this.delegateSpan?.setStatus(status)
    return this
  }

  updateName(name: string): this {
    if (this.ended) {
      return this
    }

    this.name = name
    this.delegateSpan?.updateName(name)
    return this
  }

  end(endTime?: Parameters<Span['end']>[0]): void {
    if (this.ended) {
      return
    }

    this.ended = true
    try {
      this.delegateSpan?.end(endTime)
    } finally {
      try {
        this.record(endTime)
      } finally {
        this.releaseReferences()
      }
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
    this.events.push({
      name: 'exception',
      timestamp: getTimestamp(time),
      attributes: getSpanStoreExceptionAttributes(this.exception),
    })
    this.delegateSpan?.recordException(exception, time)
  }

  private record(endTime: Parameters<Span['end']>[0]): void {
    const recordAttributes =
      Object.keys(this.attributes).length > 0 ? this.attributes : undefined

    this.recordSpan?.({
      name: this.name,
      category: getLocalSpanCategory(recordAttributes),
      startTime: this.startTime,
      durationMs: Math.max(0, getTimestamp(endTime) - this.startTime),
      status: this.statusCode === SpanStatusCode.ERROR ? 'error' : 'ok',
      traceId: this.spanContextValue.traceId,
      spanId: this.spanContextValue.spanId,
      parentSpanId: this.parentSpanId,
      route:
        getStringAttribute(recordAttributes, 'next.route') ??
        getStringAttribute(recordAttributes, 'http.route'),
      url: getStringAttribute(recordAttributes, 'http.url'),
      attributes: recordAttributes,
      links: this.links,
      events: this.events.length > 0 ? this.events : undefined,
      error: this.getRecordError(),
    })
  }

  private releaseReferences(): void {
    // AsyncLocalStorage can keep an ended span reachable when work spawned
    // inside the span outlives it. Keep only the immutable span context and
    // primitive timing/identity fields needed by the Span API after end.
    this.name = ''
    this.attributes = {}
    this.events = []
    this.delegateSpan = undefined
    this.openTelemetrySpan = undefined
    this.links = undefined
    this.recordSpan = undefined
    this.statusMessage = undefined
    this.exception = undefined
  }

  private getRecordError():
    | {
        type?: string
        message?: string
      }
    | undefined {
    if (this.exception) {
      return this.exception
    }

    if (this.statusCode === SpanStatusCode.ERROR && this.statusMessage) {
      return {
        message: this.statusMessage,
      }
    }

    return undefined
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

function getTimestamp(time?: SpanOptions['startTime']): number {
  if (time instanceof Date) {
    return time.getTime()
  }

  if (Array.isArray(time)) {
    return hrTimeToMilliseconds(time)
  }

  if (typeof time === 'number') {
    return time < performance.timeOrigin / 2
      ? performance.timeOrigin + time
      : time
  }

  return performance.timeOrigin + performance.now()
}

function hrTimeToMilliseconds([seconds, nanoseconds]: readonly [
  number,
  number,
]): number {
  return seconds * 1000 + nanoseconds / 1_000_000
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
):
  | {
      type?: string
      message?: string
    }
  | undefined {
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

function getSpanStoreExceptionAttributes(
  exception:
    | {
        type?: string
        message?: string
      }
    | undefined
): SpanStoreAttributes | undefined {
  if (!exception) {
    return undefined
  }

  const attributes: SpanStoreAttributes = {}
  if (exception.type !== undefined) {
    attributes['exception.type'] = exception.type
  }
  if (exception.message !== undefined) {
    attributes['exception.message'] = exception.message
  }
  return Object.keys(attributes).length > 0 ? attributes : undefined
}

function getCurrentRequestIdentity(): RequestIdentity {
  try {
    const { getRequestInsightsIdentity } =
      require('./request-insights-identity') as typeof import('./request-insights-identity')
    const { workAsyncStorage } =
      require('../../app-render/work-async-storage.external') as typeof import('../../app-render/work-async-storage.external')
    const { workUnitAsyncStorage } =
      require('../../app-render/work-unit-async-storage.external') as typeof import('../../app-render/work-unit-async-storage.external')
    const workStore = workAsyncStorage.getStore()
    const workUnitStore = workUnitAsyncStorage.getStore()
    const requestInsightsIdentity = getRequestInsightsIdentity()
    const url =
      workUnitStore && 'url' in workUnitStore ? workUnitStore.url : undefined

    return {
      requestId: requestInsightsIdentity?.requestId ?? workStore?.requestId,
      requestInsightSource: requestInsightsIdentity?.source,
      requestInsightProxyStatus: requestInsightsIdentity?.proxyStatus,
      htmlRequestId:
        requestInsightsIdentity?.htmlRequestId ?? workStore?.htmlRequestId,
      url: url ? `${url.pathname}${url.search}` : requestInsightsIdentity?.url,
    }
  } catch {
    return {}
  }
}
