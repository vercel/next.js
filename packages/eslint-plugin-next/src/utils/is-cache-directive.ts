// Match the handler name syntax accepted by next.config's cacheHandlers.
// The compiler checks whether a named handler is registered.
export function isCacheDirective(
  value: unknown
): value is 'use cache' | `use cache: ${string}` {
  return typeof value === 'string' && /^use cache(?:: [a-z-]+)?$/.test(value)
}
