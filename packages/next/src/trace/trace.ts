import {
  runSpan,
  runSpanAsync,
  SpanRecording,
} from '../shared/lib/span-recording'
import { reporter } from './report'
import type { SpanId, TraceEvent, TraceState } from './types'

const NUM_OF_MICROSEC_IN_NANOSEC = BigInt('1000')
const NUM_OF_MILLISEC_IN_NANOSEC = BigInt('1000000')

let count = 0
let defaultParentSpanId: SpanId | undefined
let shouldSaveTraceEvents: boolean | undefined
let savedTraceEvents: TraceEvent[] = []

const RECORD_SPAN_THRESHOLD_MS = parseInt(
  process.env.NEXT_TRACE_SPAN_THRESHOLD_MS ?? '-1'
)

interface Attributes {
  [key: string]: unknown
}

export enum SpanStatus {
  Started = 'started',
  Stopped = 'stopped',
}

export class Span {
  readonly name: string
  private readonly id: SpanId
  private readonly parentId?: SpanId
  private readonly startTime: bigint
  private readonly wallStartTimeMs: number
  private readonly recording: SpanRecording<unknown, true>

  constructor({
    name,
    parentId,
    attrs,
    startTime,
    wallStartTimeMs,
  }: {
    name: string
    parentId?: SpanId
    attrs?: Attributes
    // Monotonic nanoseconds, paired with an independent wall-clock timestamp.
    startTime?: bigint
    wallStartTimeMs?: number
  }) {
    this.name = name
    this.id = ++count
    this.parentId = parentId ?? defaultParentSpanId
    // Saved trace events keep a live reference to the tags after stop().
    this.recording = new SpanRecording(attrs, true)
    this.startTime = startTime ?? process.hrtime.bigint()
    this.wallStartTimeMs = wallStartTimeMs ?? Date.now()
  }

  stop(stopTime?: bigint): void {
    if (!this.recording.finish()) return
    if (this.recording.error) this.recording.setAttribute('failed', true)

    // The on-disk timestamp and duration are monotonic microseconds. The
    // independent wall-clock timestamp lets readers reconstruct actual time.
    const end = stopTime ?? process.hrtime.bigint()
    const duration = (end - this.startTime) / NUM_OF_MICROSEC_IN_NANOSEC
    if (duration > Number.MAX_SAFE_INTEGER) {
      throw new Error(`Duration is too long to express as float64: ${duration}`)
    }

    if (duration > RECORD_SPAN_THRESHOLD_MS * 1000) {
      const event: TraceEvent = {
        name: this.name,
        id: this.id,
        parentId: this.parentId,
        timestamp: Number(this.startTime / NUM_OF_MICROSEC_IN_NANOSEC),
        duration: Number(duration),
        startTime: this.wallStartTimeMs,
        tags: this.recording.attributes,
      }
      reporter.report(event)
      if (shouldSaveTraceEvents) savedTraceEvents.push(event)
    }
  }

  traceChild(name: string, attrs?: Attributes): Span {
    return new Span({ name, parentId: this.id, attrs })
  }

  // The caller supplies epoch nanoseconds; translate to monotonic time once
  // for both endpoints, preserving the original wall-clock start separately.
  manualTraceChild(
    name: string,
    startTime?: bigint,
    stopTime?: bigint,
    attrs?: Attributes
  ): void {
    const correction =
      process.hrtime.bigint() - BigInt(Date.now()) * NUM_OF_MILLISEC_IN_NANOSEC
    const span = new Span({
      name,
      parentId: this.id,
      attrs,
      startTime: startTime === undefined ? undefined : startTime + correction,
      wallStartTimeMs:
        startTime === undefined
          ? undefined
          : Number(startTime / NUM_OF_MILLISEC_IN_NANOSEC),
    })
    span.stop(stopTime === undefined ? undefined : stopTime + correction)
  }

  getId(): SpanId {
    return this.id
  }

  setAttribute(key: string, value: unknown): this {
    this.recording.setAttribute(key, value)
    return this
  }

  traceFn<T>(fn: (span: Span) => T): T {
    return runSpan(
      () => fn(this),
      () => this.recording.recordError(true),
      () => this.stop()
    )
  }

  traceAsyncFn<T>(fn: (span: Span) => T | Promise<T>): Promise<T> {
    return runSpanAsync(
      () => fn(this),
      () => this.recording.recordError(true),
      () => this.stop()
    )
  }
}

export const trace = (name: string, parentId?: SpanId, attrs?: Attributes) =>
  new Span({ name, parentId, attrs })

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
