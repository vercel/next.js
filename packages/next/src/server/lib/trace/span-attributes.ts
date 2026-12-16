import type { AttributeValue } from 'next/dist/compiled/@opentelemetry/api'

export function normalizeSpanStoreAttributes(
  attributes: Partial<Record<string, AttributeValue | undefined>>
): Record<string, AttributeValue> {
  // Keep Request Insights attributes serializable even for callers that
  // supplied values outside the type contract at runtime.
  const entries: [string, AttributeValue][] = []
  for (const key of Object.keys(attributes)) {
    try {
      const value = attributes[key]
      if (value === null || value === undefined) continue
      if (
        typeof value === 'string' ||
        typeof value === 'number' ||
        typeof value === 'boolean' ||
        Array.isArray(value)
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
