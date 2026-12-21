import type { SpanId, TraceEvent } from '../../trace/types'

const NANOSECONDS_PER_MICROSECOND = BigInt(1_000)
const NANOSECONDS_PER_MILLISECOND = BigInt(1_000_000)

export type FileTrace = {
  nextId(): SpanId
  monotonicNow(): bigint
  wallNow(): number
  thresholdMs: number
  report(event: TraceEvent): void
}

type Attributes<Attribute = unknown> = Record<string, Attribute>

export type FileTraceStart = {
  // Monotonic nanoseconds, paired with an independent wall-clock timestamp.
  startTime?: bigint
  wallStartTimeMs?: number
}

/** The file-trace span, also used without a file sink by Request Insights. */
export class Span<Attribute = unknown> {
  readonly name: string
  private readonly file?: {
    trace: FileTrace
    id: SpanId
    parentId?: SpanId
    startTime: bigint
    wallStartTimeMs: number
  }
  private readonly attributes: Attributes<Attribute>
  private stopped = false
  private failed = false

  constructor({
    name,
    attrs,
    fileTrace,
    parentId,
    startTime,
    wallStartTimeMs,
  }: {
    name: string
    attrs?: Attributes<Attribute>
    fileTrace?: FileTrace
    parentId?: SpanId
  } & FileTraceStart) {
    this.name = name
    this.attributes = { ...attrs }
    if (fileTrace) {
      this.file = {
        trace: fileTrace,
        id: fileTrace.nextId(),
        parentId,
        startTime: startTime ?? fileTrace.monotonicNow(),
        wallStartTimeMs: wallStartTimeMs ?? fileTrace.wallNow(),
      }
    }
  }

  isRecording(): boolean {
    return !this.stopped
  }

  stop(stopTime?: bigint): void {
    if (this.stopped) return
    this.stopped = true
    if (!this.file) return

    const { trace, id, parentId, startTime, wallStartTimeMs } = this.file
    // Saved trace events keep a live reference to the tags after stop().
    const tags: Attributes = this.attributes
    if (this.failed) tags.failed = true

    // The on-disk timestamp and duration are monotonic microseconds. The
    // independent wall-clock timestamp lets readers reconstruct actual time.
    const end = stopTime ?? trace.monotonicNow()
    const duration = (end - startTime) / NANOSECONDS_PER_MICROSECOND
    if (duration > Number.MAX_SAFE_INTEGER) {
      throw new Error(`Duration is too long to express as float64: ${duration}`)
    }

    if (duration > trace.thresholdMs * 1000) {
      trace.report({
        name: this.name,
        id,
        parentId,
        timestamp: Number(startTime / NANOSECONDS_PER_MICROSECOND),
        duration: Number(duration),
        startTime: wallStartTimeMs,
        tags,
      })
    }
  }

  traceChild(name: string, attrs?: Attributes): Span {
    const { trace: fileTrace, id: parentId } = this.getFile()
    return new Span({ name, parentId, attrs, fileTrace })
  }

  // The caller supplies epoch nanoseconds; translate to monotonic time once
  // for both endpoints, preserving the original wall-clock start separately.
  manualTraceChild(
    name: string,
    startTime?: bigint,
    stopTime?: bigint,
    attrs?: Attributes
  ): void {
    const { trace: fileTrace, id: parentId } = this.getFile()
    const correction =
      fileTrace.monotonicNow() -
      BigInt(fileTrace.wallNow()) * NANOSECONDS_PER_MILLISECOND
    const span = new Span({
      name,
      parentId,
      attrs,
      fileTrace,
      startTime: startTime === undefined ? undefined : startTime + correction,
      wallStartTimeMs:
        startTime === undefined
          ? undefined
          : Number(startTime / NANOSECONDS_PER_MILLISECOND),
    })
    span.stop(stopTime === undefined ? undefined : stopTime + correction)
  }

  private getFile() {
    if (!this.file) {
      throw new Error('This span does not report file trace events')
    }
    return this.file
  }

  getId(): SpanId {
    return this.getFile().id
  }

  getAttributes(): Readonly<Attributes<Attribute>> {
    return this.attributes
  }

  setAttribute(key: string, value: Attribute): this {
    this.attributes[key] = value
    return this
  }

  traceFn<T>(fn: (span: Span<Attribute>) => T): T {
    try {
      return fn(this)
    } catch (error) {
      if (this.isRecording()) this.failed = true
      throw error
    } finally {
      this.stop()
    }
  }

  traceAsyncFn<T>(fn: (span: Span<Attribute>) => T | Promise<T>): Promise<T> {
    return runSpanAsync(
      () => fn(this),
      () => {
        if (this.isRecording()) this.failed = true
      },
      () => this.stop()
    )
  }
}

export async function runSpanAsync<T>(
  run: () => T | Promise<T>,
  recordError: (error: unknown) => void,
  finish: () => void
): Promise<T> {
  try {
    return await run()
  } catch (error) {
    try {
      recordError(error)
    } catch {
      // Recording details is best effort; preserve the callback's thrown value.
    }
    throw error
  } finally {
    finish()
  }
}
