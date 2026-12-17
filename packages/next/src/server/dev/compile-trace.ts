import { teardownTraceSubscriber } from '../../build/swc'
import { formatCompileTrigger } from '../../shared/lib/format-compile-trigger'
import { flushAllTraces, trace, type Span } from '../../trace'

// Both dev bundlers track their own compilation batches. Only the first
// route trigger in a batch starts a span; later updates must not replace it.
export class DevCompileTrace {
  private span: Span | undefined

  start(trigger: string | undefined) {
    if (this.span || !trigger || trigger === 'initial') return

    this.span = trace('compile-path', undefined, {
      trigger: formatCompileTrigger(trigger),
    })
  }

  finish() {
    this.span?.stop()
    this.span = undefined

    // Flush at the compile boundary even when there was no route-specific
    // span (e.g. webpack's initial build) or console output is disabled.
    flushAllTraces()
    teardownTraceSubscriber()
  }
}
