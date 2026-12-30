// Calling a member of a namespace import passes the namespace as `this` with the default options
// (re-exports followed, no module fragments). Scope hoisting is disabled so that `lib.js` is not
// merged into this module.
import * as ns from './lib.js'

it('keeps the namespace as the receiver for method calls', () => {
  expect(ns.method()).toBe('has-this')
})

it('keeps the namespace as the receiver for optional calls', () => {
  expect(ns.method?.()).toBe('has-this')
})

it('keeps the namespace as the receiver for tagged templates', () => {
  expect(ns.tag`x`).toBe('has-this')
})

it('detaches the receiver for an indirect call', () => {
  expect((0, ns.method)()).toBe('no-this')
})
