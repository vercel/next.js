// A named import is called without a receiver, however the call is written. Turbopack reads it
// off the module namespace, and that namespace must not leak into the call as `this`.
import { method, tag } from './lib.js'

it('calls a named import without a receiver', () => {
  expect(method()).toBe('no-this')
})

it('calls a parenthesized named import without a receiver', () => {
  // prettier-ignore
  expect((method)()).toBe('no-this')
})

it('calls a named import optionally without a receiver', () => {
  expect(method?.()).toBe('no-this')
})

it('calls a named import as a template tag without a receiver', () => {
  expect(tag`x`).toBe('no-this')
})
