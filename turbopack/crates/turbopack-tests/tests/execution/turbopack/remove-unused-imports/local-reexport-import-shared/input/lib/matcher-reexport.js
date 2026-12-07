import { PATTERN } from './patterns.js'

// Reads the import while evaluating the module, for a local export.
export const PATTERN_SOURCE = PATTERN.source

// Re-exports the same import through a local export list.
export { PATTERN }

export function matches(value) {
  return PATTERN.test(value)
}
