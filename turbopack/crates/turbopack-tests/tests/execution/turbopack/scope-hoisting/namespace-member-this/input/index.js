import * as ns from './ns.js'

// Known scope hoisting gap: `ns.method()` should call `method` with the
// namespace object as `this`. Namespace member accesses are rewritten to direct
// binding accesses (for tree shaking), and when `ns.js` is merged into the same
// scope hoisting group the binding is a local variable, so the call becomes a
// plain `method()` call and `this` is `undefined`.
//
// These tests document the current behavior. See the
// `namespace-member-this-no-hoisting` fixture for the expected behavior when
// the modules are not merged.

it('loses the receiver for a namespace member call', () => {
  expect(ns.method()).toBe('no-this')
})

it('loses the receiver for an optional namespace member call', () => {
  expect(ns.method?.()).toBe('no-this')
})

it('loses the receiver for a namespace member tagged template', () => {
  expect(ns.tag`a${1}b`).toBe('no-this')
})
