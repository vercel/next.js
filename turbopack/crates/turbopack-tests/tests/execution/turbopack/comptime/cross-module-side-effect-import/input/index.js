// `constants.js` uses the `'use turbopack: constants'` directive and also has
// a side-effect import. Inlining its exports must not drop that import: it
// still has to be resolved and evaluated.
import { SOME_VALUE } from './constants'

function someValue() {
  return SOME_VALUE
}

it('inlines a constant export', () => {
  expect(someValue()).toBe('x')

  const code = someValue.toString()
  expect(code).toContain('"TURBOPACK compile-time value", "x"')
})

it('evaluates side-effect imports of the constants module', () => {
  expect(globalThis.constantsSideEffectEvaluated).toBe(true)
})
