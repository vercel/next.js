// Timing, identity, error formatting and delivery belong to the trace adapter.
export class SpanRecording<Attribute, RecordedError> {
  private finished = false
  private recordedAttributes: Record<string, Attribute>
  private recordedError: RecordedError | undefined

  constructor(
    attributes?: Record<string, Attribute>,
    private readonly allowAttributeUpdatesAfterFinish = false
  ) {
    this.recordedAttributes = { ...attributes }
  }

  get attributes(): Readonly<Record<string, Attribute>> {
    return this.recordedAttributes
  }

  get error(): RecordedError | undefined {
    return this.recordedError
  }

  setAttribute(key: string, value: Attribute): boolean {
    if (this.finished && !this.allowAttributeUpdatesAfterFinish) return false
    this.recordedAttributes[key] = value
    return true
  }

  setAttributes(attributes: Readonly<Record<string, Attribute>>): boolean {
    if (this.finished && !this.allowAttributeUpdatesAfterFinish) return false
    for (const key of Object.keys(attributes)) {
      const value = attributes[key]
      if (value !== undefined) this.recordedAttributes[key] = value
    }
    return true
  }

  recordError(error: RecordedError | undefined): void {
    if (!this.finished) this.recordedError = error
  }

  release(): void {
    this.recordedAttributes = {}
    this.recordedError = undefined
  }

  isRecording(): boolean {
    return !this.finished
  }

  finish(): boolean {
    if (this.finished) return false
    this.finished = true
    return true
  }
}

function recordAndRethrow(
  error: unknown,
  recordError: (error: unknown) => void
): never {
  try {
    recordError(error)
  } catch {
    // Error recording is best effort. An unreadable error must not replace the
    // value thrown by the traced callback.
  }
  throw error
}

export function runSpan<T>(
  run: () => T,
  recordError: (error: unknown) => void,
  finish: () => void
): T {
  try {
    return run()
  } catch (error) {
    recordAndRethrow(error, recordError)
  } finally {
    finish()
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
    recordAndRethrow(error, recordError)
  } finally {
    finish()
  }
}
