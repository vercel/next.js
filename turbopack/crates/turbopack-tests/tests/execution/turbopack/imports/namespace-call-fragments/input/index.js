// Calling a member of a namespace import passes the namespace as `this`, also when the module is
// split into fragments.
import * as ns from './lib.js'

it('keeps the namespace as the receiver for method calls', () => {
  expect(ns.method()).toBe('has-this')
})

it('keeps the namespace as the receiver for optional calls', () => {
  expect(ns.method?.()).toBe('has-this')
})
