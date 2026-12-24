const NANOSECONDS_PER_MILLISECOND = BigInt(1_000_000)

type Attributes<Attribute = unknown> = Record<string, Attribute>

type CompletedSpan = {
  name: string
  id: number
  parentId?: number
  startTime: bigint
  endTime: bigint
  wallStartTimeMs: number
  // The live attributes, not a snapshot. A consumer can copy them if needed.
  attributes: Attributes
  failed: boolean
}

export type SpanHooks = {
  nextId(): number
  monotonicNow(): bigint
  wallNow(): number
  onEnd(span: CompletedSpan): void
}

export type SpanTiming = {
  // Monotonic nanoseconds, paired with an independent wall-clock timestamp.
  startTime?: bigint
  wallStartTimeMs?: number
}

/** Tracks a span's lifecycle and optionally delivers its completed timing. */
export class Span<Attribute = unknown> {
  readonly name: string
  private readonly timing?: {
    hooks: SpanHooks
    id: number
    parentId?: number
    startTime: bigint
    wallStartTimeMs: number
  }
  private readonly attributes: Attributes<Attribute>
  private stopped = false
  private failed = false

  constructor({
    name,
    attrs,
    hooks,
    parentId,
    startTime,
    wallStartTimeMs,
  }: {
    name: string
    attrs?: Attributes<Attribute>
    hooks?: SpanHooks
    parentId?: number
  } & SpanTiming) {
    this.name = name
    this.attributes = { ...attrs }
    if (hooks) {
      this.timing = {
        hooks,
        id: hooks.nextId(),
        parentId,
        startTime: startTime ?? hooks.monotonicNow(),
        wallStartTimeMs: wallStartTimeMs ?? hooks.wallNow(),
      }
    }
  }

  isRecording(): boolean {
    return !this.stopped
  }

  stop(stopTime?: bigint): void {
    if (this.stopped) return
    this.stopped = true
    if (!this.timing) return

    const { hooks, id, parentId, startTime, wallStartTimeMs } = this.timing
    hooks.onEnd({
      name: this.name,
      id,
      parentId,
      startTime,
      endTime: stopTime ?? hooks.monotonicNow(),
      wallStartTimeMs,
      attributes: this.attributes,
      failed: this.failed,
    })
  }

  traceChild(name: string, attrs?: Attributes): Span {
    const { hooks, id: parentId } = this.getTiming()
    return new Span({ name, parentId, attrs, hooks })
  }

  // The caller supplies epoch nanoseconds; translate to monotonic time once
  // for both endpoints, preserving the original wall-clock start separately.
  manualTraceChild(
    name: string,
    startTime?: bigint,
    stopTime?: bigint,
    attrs?: Attributes
  ): void {
    const { hooks, id: parentId } = this.getTiming()
    const correction =
      hooks.monotonicNow() -
      BigInt(hooks.wallNow()) * NANOSECONDS_PER_MILLISECOND
    const span = new Span({
      name,
      parentId,
      attrs,
      hooks,
      startTime: startTime === undefined ? undefined : startTime + correction,
      wallStartTimeMs:
        startTime === undefined
          ? undefined
          : Number(startTime / NANOSECONDS_PER_MILLISECOND),
    })
    span.stop(stopTime === undefined ? undefined : stopTime + correction)
  }

  private getTiming() {
    if (!this.timing) {
      throw new Error('This span has no tracing hooks')
    }
    return this.timing
  }

  getId(): number {
    return this.getTiming().id
  }

  getAttributes(): Readonly<Attributes<Attribute>> {
    return this.attributes
  }

  setAttribute(key: string, value: Attribute): this {
    this.attributes[key] = value
    return this
  }

  protected recordError(_error: unknown): void {
    if (this.isRecording()) this.failed = true
  }

  traceFn<T>(fn: (span: this) => T): T {
    try {
      return fn(this)
    } catch (error) {
      this.recordError(error)
      throw error
    } finally {
      this.stop()
    }
  }

  traceAsyncFn<T>(fn: (span: this) => T | Promise<T>): Promise<T> {
    return runSpanAsync(
      () => fn(this),
      (error) => this.recordError(error),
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
