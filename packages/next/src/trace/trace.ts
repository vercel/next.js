import { Span, type SpanHooks, type SpanTiming } from '../shared/lib/trace-span'
import { reporter } from './report'
import type { SpanId, TraceEvent, TraceState } from './types'

// File spans must be created through trace() to attach the file sink.
export type { Span }

const NANOSECONDS_PER_MICROSECOND = BigInt(1_000)
const traceSpanThresholdMs = parseInt(
  process.env.NEXT_TRACE_SPAN_THRESHOLD_MS ?? '-1'
)
const NUM_OF_MILLISEC_IN_NANOSEC = BigInt('1000000')

let count = 0
let defaultParentSpanId: SpanId | undefined
let shouldSaveTraceEvents: boolean | undefined
let savedTraceEvents: TraceEvent[] = []

const fileTraceHooks: SpanHooks = {
  nextId: () => ++count,
  monotonicNow: () => process.hrtime.bigint(),
  wallNow: () => Date.now(),
  onEnd({
    name,
    id,
    parentId,
    startTime,
    endTime,
    wallStartTimeMs,
    attributes,
    failed,
  }) {
    // Saved events share the span's live tags, even after stop().
    if (failed) attributes.failed = true

    // File timestamps and durations are monotonic microseconds. The separate
    // wall-clock timestamp lets readers reconstruct actual time.
    const duration = (endTime - startTime) / NANOSECONDS_PER_MICROSECOND
    if (duration > Number.MAX_SAFE_INTEGER) {
      throw new Error(`Duration is too long to express as float64: ${duration}`)
    }
    if (duration > traceSpanThresholdMs * 1_000) {
      const event: TraceEvent = {
        name,
        id,
        parentId,
        timestamp: Number(startTime / NANOSECONDS_PER_MICROSECOND),
        duration: Number(duration),
        startTime: wallStartTimeMs,
        tags: attributes,
      }
      reporter.report(event)
      if (shouldSaveTraceEvents) savedTraceEvents.push(event)
    }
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
  timing?: SpanTiming
) =>
  new Span({
    name,
    parentId: parentId ?? defaultParentSpanId,
    attrs,
    hooks: fileTraceHooks,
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
