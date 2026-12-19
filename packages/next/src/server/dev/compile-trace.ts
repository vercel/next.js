import { formatCompileTrigger } from '../../shared/lib/format-compile-trigger'
import { Span } from '../../trace'
import { beginDevActivity } from '../lib/trace/dev-activity'

export type CompileOutcome = 'ok' | 'error' | 'interrupted'

export function startCompilePathSpan(trigger: string) {
  const attributes = { trigger: formatCompileTrigger(trigger) }
  const startTime = process.hrtime.bigint()
  const wallStartTimeMs = Date.now()
  const span = new Span({
    name: 'compile-path',
    attrs: attributes,
    startTime,
    wallStartTimeMs,
  })
  // Capture the request context at compile start and share the file span's
  // timestamps with the Request Insights projection.
  const activity = beginDevActivity(span.name, {
    attributes,
    startTime: wallStartTimeMs,
  })
  return (outcome: CompileOutcome) => {
    const stopTime = process.hrtime.bigint()
    span.stop(stopTime)
    if (outcome !== 'interrupted') {
      activity?.finish(
        outcome,
        wallStartTimeMs + Number(stopTime - startTime) / 1e6
      )
    }
  }
}
