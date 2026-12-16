// Timing, identity and delivery belong to the trace adapter. The lifecycle
// only claims completion once and manages errors from the traced callback.
export class SpanLifecycle {
  private finished = false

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
