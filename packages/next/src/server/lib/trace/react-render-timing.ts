import { createLocalSpanId } from './local-span-recorder'
import type { SpanStoreRecord } from './span-store'
import type { ReactTimingRecord } from '../../../shared/lib/react-debug-timing'

export function createReactTimingSpanRecords(
  timings: readonly ReactTimingRecord[],
  context: Pick<
    SpanStoreRecord,
    | 'requestId'
    | 'requestInsightSource'
    | 'requestInsightProxyStatus'
    | 'htmlRequestId'
    | 'route'
    | 'url'
  > & { traceId: string; parentSpanId: string },
  renderId: string
): SpanStoreRecord[] {
  return timings.map((timing) => {
    let status: SpanStoreRecord['status']
    switch (timing.outcome) {
      case 'errored':
        // React marks any rejected await, including ones the component caught.
        if (timing.kind === 'component') status = 'error'
        break
      case 'completed':
        status = 'ok'
        break
      case 'aborted':
      case undefined:
        break
    }
    return {
      ...context,
      name: `ReactServerComponents.${timing.kind}`,
      category: 'application',
      spanId: createLocalSpanId(context.parentSpanId),
      timestamp: timing.startTime + timing.durationMs,
      startTime: timing.startTime,
      durationMs: timing.durationMs,
      status,
      attributes: {
        'next.span_type': `ReactServerComponents.${timing.kind}`,
        'next.span_name': `${timing.kind === 'component' ? 'render' : 'await'} ${timing.name}`,
        'next.span_category': 'application',
        'next.rsc.kind': timing.kind,
        'next.rsc.render_id': renderId,
        'next.rsc.environment': timing.environment,
        'next.rsc.observation': 'decoded',
        ...(timing.outcome ? { 'next.rsc.outcome': timing.outcome } : {}),
        'next.rsc.timing':
          timing.kind === 'component' ? 'render-interval' : 'await',
        ...(timing.source
          ? {
              'next.rsc.source.file': timing.source.file,
              'next.rsc.source.line': timing.source.line,
              'next.rsc.source.column': timing.source.column,
              'next.rsc.source.name': timing.source.methodName,
            }
          : {}),
        ...(timing.ownerName ? { 'next.rsc.owner': timing.ownerName } : {}),
        ...(timing.componentPath
          ? { 'next.rsc.component_path': timing.componentPath }
          : {}),
      },
    }
  })
}
