import * as ns from './ns.js'

// Same input as the `namespace-member-this` fixture, but without scope
// hoisting: the namespace member calls keep the namespace object as `this`.

it('keeps the receiver for a namespace member call', () => {
  expect(ns.method()).toBe('has-this')
})

it('keeps the receiver for an optional namespace member call', () => {
  expect(ns.method?.()).toBe('has-this')
})

it('keeps the receiver for a namespace member tagged template', () => {
  expect(ns.tag`a${1}b`).toBe('has-this:a|b:1')
})
