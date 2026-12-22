// Constant imports of an async module are captured into locals. The capture must run after the
// async dependency has resolved, not when the importing module first starts evaluating, or it
// reads the bindings off a namespace that isn't ready yet.
import { value, getValue } from './async-dep.js'
import * as ns from './async-dep.js'
import { reexportedValue } from './reexport.js'

it('reads constant imports of an async module after it resolved', () => {
  expect(value).toBe('async-constant')
  expect(getValue()).toBe('async-constant')
})

it('reads namespace members of an async module after it resolved', () => {
  expect(ns.value).toBe('async-constant')
  expect(ns.getValue()).toBe('async-constant')
})

it('reads re-exported constants of an async module after it resolved', () => {
  expect(reexportedValue).toBe('async-constant')
})
