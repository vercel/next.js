// Types for the bundled OpenTelemetry API when the optional peer is absent.
export type AttributeValue =
  | string
  | number
  | boolean
  | readonly (string | number | boolean)[]

export type Context = unknown
export type SpanContext = {
  traceId: string
  spanId: string
  traceFlags: number
}
export type SpanStatusCode = number
export type SpanOptions = {
  startTime?: unknown
  links?: unknown
}
export interface Span {
  spanContext(): SpanContext
  setAttribute(key: string, value: AttributeValue): this
  setAttributes(attributes: Record<string, AttributeValue>): this
  addEvent(
    name: string,
    attributesOrStartTime?: unknown,
    startTime?: unknown
  ): this
  setStatus(status: { code: SpanStatusCode; message?: string }): this
  updateName(name: string): this
  end(endTime?: unknown): void
  isRecording(): boolean
  recordException(exception: Error | string, time?: unknown): void
}
export type Tracer = unknown
