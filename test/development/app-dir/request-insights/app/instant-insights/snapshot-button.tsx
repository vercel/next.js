'use client'

import {
  dispatcher,
  getSerializedOverlayState,
} from 'next/dist/compiled/next-devtools'

export function EmitRequestInsightsSnapshot() {
  return (
    <button
      id="emit-request-insights-snapshot"
      onClick={() => {
        const startTime = Date.now()
        dispatcher.onRequestInsightsSnapshot({
          requests: [
            // Retain live cursors; adding fixture rows shouldn't look like a
            // missed window to the next real HMR update.
            ...(getSerializedOverlayState()?.requestInsights ?? []),
            ...Array.from({ length: 200 }, (_, index) => ({
              requestId: `synthetic-request-${index}`,
              kind: 'request' as const,
              source: 'page' as const,
              htmlRequestId: `synthetic-document-${index}`,
              route: `/synthetic-${index}`,
              url: `/synthetic-${index}`,
              startTime: startTime + index,
              durationMs: index + 1,
              status: 'ok' as const,
              spans: [],
              fetches: [],
            })),
            {
              requestId: 'synthetic-internal-request',
              kind: 'instant-insights',
              parentRequestId: 'synthetic-evicted-request',
              htmlRequestId: 'synthetic-internal-document',
              route: '/synthetic-internal',
              url: '/synthetic-internal',
              startTime: startTime + 200,
              durationMs: 1,
              status: 'ok',
              spans: [
                {
                  name: 'Run validation',
                  category: 'nextjs',
                  startTime: startTime + 200,
                  durationMs: 1,
                  status: 'ok',
                  attributes: {
                    'next.span_type': 'AppRender.instantInsights.runValidation',
                    'next.request_insights.omitted_spans': 3,
                  },
                },
              ],
              fetches: [],
            },
          ],
        })
      }}
      type="button"
    >
      Emit Request Insights snapshot
    </button>
  )
}
