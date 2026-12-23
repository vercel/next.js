import {
  Span as RecordingSpan,
  type SpanHooks,
  type SpanTiming,
} from '../shared/lib/trace-span'
import type {
  ReportingSpan,
  ReportingSpanContext,
} from '../server/lib/trace/local-span-replay.node'
import type { SpanStoreAttributes } from '../server/lib/trace/span-store'
import { reporter } from './report'
import type {
  SpanId,
  TraceEvent,
  TraceState,
  ReportingSpanSelection,
  ToolingMeasurementKind,
} from './types'

const NANOSECONDS_PER_MICROSECOND = BigInt(1_000)
const NANOSECONDS_PER_MILLISECOND = BigInt(1_000_000)
const traceSpanThresholdMs = parseInt(
  process.env.NEXT_TRACE_SPAN_THRESHOLD_MS ?? '-1'
)

let count = 0
let defaultParentSpanId: SpanId | undefined
let shouldSaveTraceEvents: boolean | undefined
let savedTraceEvents: TraceEvent[] = []
let savedReportingSpanSelections: ReportingSpanSelection[] = []

let replay:
  | typeof import('../server/lib/trace/local-span-replay.node')
  | undefined
function getReplay() {
  // Production runtime bundles never report build or dev tooling spans.
  if (
    process.env.NEXT_RUNTIME === 'edge' ||
    (process.env.NEXT_MINIMAL && !process.env.__NEXT_DEV_SERVER)
  ) {
    return undefined
  } else {
    return (replay ??=
      require('../server/lib/trace/local-span-replay.node') as typeof import('../server/lib/trace/local-span-replay.node'))
  }
}

function sampleClock() {
  return (
    getReplay()?.getTraceClock() ?? {
      monotonic: process.hrtime.bigint(),
      wallTimeMs: Date.now(),
    }
  )
}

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

type ReportingOptions = {
  reportToOtel?: boolean
  reportingRoot?: boolean
  measurementKind?: ToolingMeasurementKind
}

type FileSpanOptions = SpanTiming &
  ReportingOptions & {
    name: string
    parentId?: SpanId
    parent?: Span | null
    attrs?: Record<string, unknown>
    // Keep file trace declarations independent of the optional OTel peer.
    links?: {
      context: { traceId: string; spanId: string; traceFlags: number }
      attributes?: SpanStoreAttributes
    }[]
    endTime?: bigint
  }

// The shared span owns timing and ends exactly once. File and SDK reporting
// consume that same completion; neither owns Request Insights activities.
export class Span extends RecordingSpan {
  private readonly reportingContext?: ReportingSpanContext
  private readonly selectedId?: SpanId
  private exception?: { type: string; message: string; stack?: string }

  constructor(options: FileSpanOptions) {
    const { name, attrs, parent, measurementKind } = options
    const parentId =
      parent === null
        ? undefined
        : (options.parentId ?? parent?.fileId() ?? defaultParentSpanId)
    const selected = options.reportToOtel ? getReplay() : undefined
    const clock =
      selected &&
      (options.startTime === undefined || options.wallStartTimeMs === undefined)
        ? sampleClock()
        : undefined
    let { startTime, wallStartTimeMs } = options
    if (clock) {
      // Backdated observations must describe the same instant on both clocks.
      const offset =
        BigInt(clock.wallTimeMs) * NANOSECONDS_PER_MILLISECOND - clock.monotonic
      startTime ??=
        wallStartTimeMs === undefined
          ? clock.monotonic
          : BigInt(wallStartTimeMs) * NANOSECONDS_PER_MILLISECOND - offset
      wallStartTimeMs ??= Number(
        (startTime + offset) / NANOSECONDS_PER_MILLISECOND
      )
    }
    const selectedParentId = parent?.selectedId ?? parentId
    let reporting: ReportingSpan | undefined
    super({
      name,
      attrs,
      parentId,
      startTime,
      wallStartTimeMs,
      hooks: selected
        ? {
            ...fileTraceHooks,
            onEnd: (completed) => {
              const current = reporting
              reporting = undefined
              const exception = this.exception
              this.exception = undefined
              try {
                fileTraceHooks.onEnd(completed)
              } finally {
                if (current) {
                  selected.completeSpan(current, {
                    end: selected.epochTime(completed.endTime),
                    attributes: selected.normalizeReportingAttributes(
                      completed.attributes
                    ),
                    ...(completed.failed && { status: { code: 2 } }),
                    ...(exception && {
                      events: [
                        {
                          name: 'exception',
                          timestamp:
                            Number(selected.epochTime(completed.endTime)) / 1e6,
                          attributes: {
                            'exception.type': exception.type,
                            'exception.message': exception.message,
                            ...(exception.stack && {
                              'exception.stacktrace': exception.stack,
                            }),
                          },
                        },
                      ],
                    }),
                  })
                }
              }
            },
          }
        : fileTraceHooks,
    })
    if (selected) {
      const id = this.fileId()
      this.selectedId = id
      if (shouldSaveTraceEvents) {
        savedReportingSpanSelections.push({
          id,
          parentId: selectedParentId,
          ...(measurementKind && { measurementKind }),
        })
      }
      reporting = selected.startSpan(
        {
          id,
          parentId: selectedParentId,
          parent: parent?.reportingContext,
          name,
          measurementKind,
          links: options.links,
          start: selected.epochTime(startTime!),
          attributes: {
            ...selected.normalizeReportingAttributes(this.getAttributes()),
            'next.tooling.id': id,
            ...(parentId === undefined
              ? {}
              : { 'next.tooling.parent_id': parentId }),
          },
        },
        options.reportingRoot
      )
      this.reportingContext = reporting?.reference ?? parent?.reportingContext
      if (options.endTime === undefined) selected.flushReporting()
    } else {
      this.selectedId = selectedParentId
      this.reportingContext = parent?.reportingContext
    }
    if (options.endTime !== undefined) this.stop(options.endTime)
  }

  private fileId(): SpanId {
    return super.getId()
  }

  override getId(): SpanId {
    const id = this.fileId()
    if (this.reportingContext?.id === id) {
      getReplay()?.retainSpanContext(this.reportingContext)
    }
    return id
  }

  override traceChild(
    name: string,
    attrs?: Record<string, unknown>,
    options?: ReportingOptions
  ): Span {
    return new Span({ ...options, name, attrs, parent: this })
  }

  override manualTraceChild(
    name: string,
    startTime?: bigint,
    endTime?: bigint,
    attrs?: Record<string, unknown>,
    options?: ReportingOptions
  ): void {
    createCompletedSpan({
      ...options,
      name,
      startTime,
      endTime,
      attrs,
      parent: this,
    })
  }

  protected override recordError(error: unknown): void {
    super.recordError(error)
    if (!this.reportingContext || !this.isRecording()) return
    try {
      this.exception =
        error instanceof Error
          ? { type: error.name, message: error.message, stack: error.stack }
          : { type: typeof error, message: String(error) }
    } catch {
      // Reporting must preserve the original thrown value.
    }
  }
}

export const trace = (
  name: string,
  parentId?: SpanId,
  attrs?: Record<string, unknown>,
  options?: SpanTiming & ReportingOptions & { parent?: Span | null }
): Span => new Span({ ...options, name, parentId, attrs })

// Completed observations arrive in epoch nanoseconds. Translate both endpoints
// with the same paired sample and retain the original wall-clock start.
function createCompletedSpan(options: FileSpanOptions): void {
  const { startTime, endTime } = options
  const clock = sampleClock()
  const correction =
    clock.monotonic - BigInt(clock.wallTimeMs) * NANOSECONDS_PER_MILLISECOND
  new Span({
    ...options,
    startTime:
      startTime === undefined ? clock.monotonic : startTime + correction,
    wallStartTimeMs:
      startTime === undefined
        ? clock.wallTimeMs
        : Number(startTime / NANOSECONDS_PER_MILLISECOND),
    endTime: endTime === undefined ? clock.monotonic : endTime + correction,
  })
}

export function recordSpan(
  completed: ReportingOptions & {
    name: string
    startTime?: bigint
    endTime?: bigint
    attributes?: Record<string, unknown>
  },
  parent?: Span
): void {
  createCompletedSpan({ ...completed, attrs: completed.attributes, parent })
}

export const flushAllTraces = () => reporter.flushAll()

/**
 * Flush and release the trace file handle. Intended for tests that need to
 * delete the directory holding the trace afterwards.
 */
export const closeAllTraces = () => reporter.close()

// This code supports workers by serializing the state of tracers when the
// worker is initialized, and serializing the trace events from the worker back
// to the main process to record when the worker is complete.
export const exportTraceState = (): TraceState => {
  const clockOffset = getReplay()?.getClockOffset()
  return {
    defaultParentSpanId,
    lastId: count,
    shouldSaveTraceEvents,
    ...(clockOffset !== undefined && { otelClockOffset: clockOffset }),
    ...(shouldSaveTraceEvents && {
      reportingSpanSelections: savedReportingSpanSelections.slice(),
    }),
  }
}
export const initializeTraceState = (state: TraceState) => {
  count = state.lastId
  defaultParentSpanId = state.defaultParentSpanId
  shouldSaveTraceEvents = state.shouldSaveTraceEvents
  savedReportingSpanSelections = []
  getReplay()?.configureState(
    defaultParentSpanId,
    !!shouldSaveTraceEvents,
    state.otelClockOffset
  )
}

export function getTraceEvents(): TraceEvent[] {
  return savedTraceEvents
}

export function recordTraceEvents(
  events: TraceEvent[],
  selections?: readonly ReportingSpanSelection[]
) {
  for (const traceEvent of events) {
    reporter.report(traceEvent)
    if (traceEvent.id > count) {
      count = traceEvent.id + 1
    }
  }
  if (shouldSaveTraceEvents) {
    savedTraceEvents.push(...events)
    if (selections) savedReportingSpanSelections.push(...selections)
  } else if (selections?.length) {
    getReplay()?.replayWorkerEvents(events, selections)
  }
}

export const clearTraceEvents = () => {
  savedReportingSpanSelections = []
  savedTraceEvents = []
}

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
    BigInt(Date.now()) * NANOSECONDS_PER_MILLISECOND - process.hrtime.bigint()
  return hrtimeValue + offset
}
