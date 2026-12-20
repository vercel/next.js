// Top-level await makes this an async module, so importers only see its namespace once it has
// finished evaluating.
await Promise.resolve()

export const value = 'async-constant'

export function getValue() {
  return value
}
