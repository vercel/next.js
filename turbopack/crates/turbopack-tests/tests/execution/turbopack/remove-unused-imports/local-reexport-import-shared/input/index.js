// Each module imports `PATTERN`, reads it while it is evaluated (for a local
// export) and in a function, and re-exports it through a local export list.
// Each consumer uses a different one of these.
import { PATTERN_SOURCE } from './lib/matcher-source.js'
import { matches } from './lib/matcher-fn.js'
import { PATTERN } from './lib/matcher-reexport.js'

it('keeps an import read during evaluation when only that export is used', () => {
  expect(PATTERN_SOURCE).toBe('bot')
})

it('keeps an import used by a function when only that export is used', () => {
  expect(matches('Somebot')).toBe(true)
})

it('keeps an import that is re-exported when only the re-export is used', () => {
  expect(PATTERN.test('Somebot')).toBe(true)
})
