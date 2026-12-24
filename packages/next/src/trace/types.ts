export type SpanId = number

// Only server-side producers select measurements. This is not a span attribute.
export type ToolingMeasurementKind =
  | 'memory-usage'
  | 'server-restart-close-to-memory-threshold'
  | 'turbopack-persistence'
  | 'turbopack-compaction'

export type ReportingSpanSelection = {
  id: SpanId
  // External topology only; TraceEvent.parentId keeps the full local hierarchy.
  parentId?: SpanId
  measurementKind?: ToolingMeasurementKind
}

export interface TraceState {
  lastId: number
  defaultParentSpanId?: SpanId
  shouldSaveTraceEvents?: boolean
  /** Shared monotonic-to-epoch mapping for app-tracer worker replay. */
  otelClockOffset?: string
  /** Internal worker sidecar, never written to legacy trace files. */
  reportingSpanSelections?: readonly ReportingSpanSelection[]
}

export type TraceEvent = {
  traceId?: string
  parentId?: SpanId
  name: string
  id: SpanId
  timestamp: number
  duration: number
  tags?: Record<string, unknown>
  startTime?: number
}
