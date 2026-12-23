import {
  NodeTracerProvider,
  SimpleSpanProcessor,
} from '@opentelemetry/sdk-trace-node'
import { createRequestInsightsSpanProcessor } from 'next/experimental/request-insights'

// The fixture runs with both SDK 1.x and 2.x.
function getParentSpanId(span: {
  parentSpanId?: string
  parentSpanContext?: { spanId: string }
}) {
  return span.parentSpanContext?.spanId ?? span.parentSpanId ?? null
}

const validationExporter = new SimpleSpanProcessor({
  export(spans, callback) {
    for (const span of spans) {
      if (span.attributes['next.span_type'] === 'AppRender.devValidation') {
        console.log(
          'test: exported validation span ' +
            JSON.stringify({
              name: span.name,
              route: span.attributes['next.route'],
              traceId: span.spanContext().traceId,
              spanId: span.spanContext().spanId,
              parentSpanId: getParentSpanId(span),
            })
        )
      }
    }
    callback({ code: 0 })
  },
  shutdown: async () => {},
})

new NodeTracerProvider({
  spanProcessors: [createRequestInsightsSpanProcessor(), validationExporter],
}).register()
