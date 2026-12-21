import {
  Span,
  type FileTrace,
  type FileTraceStart,
} from '../shared/lib/trace-span'
import { reporter } from './report'
import type { SpanId, TraceEvent, TraceState } from './types'

// File spans must be created through trace() to attach the file sink.
export type { Span }

const NUM_OF_MILLISEC_IN_NANOSEC = BigInt('1000000')

let count = 0
let defaultParentSpanId: SpanId | undefined
let shouldSaveTraceEvents: boolean | undefined
let savedTraceEvents: TraceEvent[] = []

const fileTrace: FileTrace = {
  nextId: () => ++count,
  monotonicNow: () => process.hrtime.bigint(),
  wallNow: () => Date.now(),
  thresholdMs: parseInt(process.env.NEXT_TRACE_SPAN_THRESHOLD_MS ?? '-1'),
  report(event) {
    reporter.report(event)
    if (shouldSaveTraceEvents) savedTraceEvents.push(event)
  },
}

export enum SpanStatus {
  Started = 'started',
  Stopped = 'stopped',
}

export const trace = (
  name: string,
  parentId?: SpanId,
  attrs?: Record<string, unknown>,
  timing?: FileTraceStart
) =>
  new Span({
    name,
    parentId: parentId ?? defaultParentSpanId,
    attrs,
    fileTrace,
    ...timing,
  })

export const flushAllTraces = () => reporter.flushAll()

/**
 * Flush and release the trace file handle. Intended for tests that need to
 * delete the directory holding the trace afterwards.
 */
export const closeAllTraces = () => reporter.close()

// This code supports workers by serializing the state of tracers when the
// worker is initialized, and serializing the trace events from the worker back
// to the main process to record when the worker is complete.
export const exportTraceState = (): TraceState => ({
  defaultParentSpanId,
  lastId: count,
  shouldSaveTraceEvents,
})
export const initializeTraceState = (state: TraceState) => {
  count = state.lastId
  defaultParentSpanId = state.defaultParentSpanId
  shouldSaveTraceEvents = state.shouldSaveTraceEvents
}

export function getTraceEvents(): TraceEvent[] {
  return savedTraceEvents
}

export function recordTraceEvents(events: TraceEvent[]) {
  for (const traceEvent of events) {
    reporter.report(traceEvent)
    if (traceEvent.id > count) {
      count = traceEvent.id + 1
    }
  }
  if (shouldSaveTraceEvents) {
    savedTraceEvents.push(...events)
  }
}

export const clearTraceEvents = () => (savedTraceEvents = [])

/**
 * Converts hrtime (process.hrtime.bigint()) to epoch-based nanoseconds.
 *
 * hrtime values are relative to an arbitrary point in the past, while
 * epoch-based times are nanoseconds since Unix epoch (Jan 1, 1970).
 *
 * This is useful when passing hrtime values to APIs that expect epoch-based times,
 * such as Span.manualTraceChild().
 */
export function hrtimeToEpochNanoseconds(hrtimeValue: bigint): bigint {
  const offset =
    BigInt(Date.now()) * NUM_OF_MILLISEC_IN_NANOSEC - process.hrtime.bigint()
  return hrtimeValue + offset
}
