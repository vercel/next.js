import type {
  AttributeValue,
  SpanOptions,
  SpanStatusCode,
} from 'next/dist/compiled/@opentelemetry/api'
import type { SpanStoreAttributes, SpanStoreLink } from './span-store'
import type { OpenTelemetryReadableSpan } from './request-insights-otel'

// The OTel status code is part of its public API. Keep recording independent of
// loading the runtime API.
export const SPAN_STATUS_ERROR: SpanStatusCode = 2

export function cleanSpanStoreAttributes(
  attributes:
    | Record<string, AttributeValue | undefined>
    | SpanStoreAttributes
    | undefined,
  cleanedAttributes: SpanStoreAttributes = {}
): SpanStoreAttributes {
  if (attributes) {
    for (const key of Object.keys(attributes)) {
      const value = attributes[key]
      if (value !== undefined) {
        cleanedAttributes[key] = value
      }
    }
  }
  return cleanedAttributes
}

export function getSpanStoreLinks(
  links: SpanOptions['links'] | OpenTelemetryReadableSpan['links'] | undefined
): SpanStoreLink[] | undefined {
  const spanStoreLinks = links?.map((link) => ({
    traceId: link.context.traceId,
    spanId: link.context.spanId,
    attributes: cleanSpanStoreAttributes(link.attributes),
  }))

  return spanStoreLinks?.length ? spanStoreLinks : undefined
}

export function normalizeSpanStoreAttributes(
  attributes: Partial<Record<string, AttributeValue | undefined>>
): Record<string, AttributeValue> {
  return normalizeTraceAttributes(attributes, true)
}

export function normalizeTraceAttributes(
  attributes: Readonly<Record<string, unknown>> | undefined,
  preserveArrays = false
): Record<string, AttributeValue> {
  // Keep diagnostics serializable even when values exceed the type contract.
  const entries: [string, AttributeValue][] = []
  for (const key of Object.keys(attributes ?? {})) {
    try {
      const value = attributes?.[key]
      if (value === null || value === undefined) continue
      if (
        typeof value === 'string' ||
        typeof value === 'number' ||
        typeof value === 'boolean' ||
        (preserveArrays && Array.isArray(value))
      ) {
        entries.push([key, value])
      } else {
        const encoded = JSON.stringify(value)
        if (encoded !== undefined) entries.push([key, encoded])
      }
    } catch {
      // Ignore cyclic values and throwing serializers.
    }
  }
  return Object.fromEntries(entries)
}
