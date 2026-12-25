import {
  trace,
  exportTraceState,
  flushAllTraces,
  getTraceEvents,
  initializeTraceState,
  recordTraceEvents,
  type Span,
  SpanStatus,
  hrtimeToEpochNanoseconds,
} from './trace'
import { setGlobal } from './shared'
import type { SpanId, TraceEvent, TraceState } from './types'

export {
  trace,
  exportTraceState,
  flushAllTraces,
  getTraceEvents,
  hrtimeToEpochNanoseconds,
  initializeTraceState,
  recordTraceEvents,
  type Span,
  setGlobal,
  SpanStatus,
}
export type { SpanId, TraceEvent, TraceState }
