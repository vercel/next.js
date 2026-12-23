import { formatCompileTrigger } from '../../shared/lib/format-compile-trigger'
import { Span } from '../../trace'
import { beginDevActivity } from '../lib/trace/dev-activity'

export function startCompilePathSpan(trigger: string): () => void {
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
  return () => {
    const stopTime = process.hrtime.bigint()
    span.stop(stopTime)
    activity?.finish('ok', wallStartTimeMs + Number(stopTime - startTime) / 1e6)
  }
}
