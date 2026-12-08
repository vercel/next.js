// Traversing the require in lazy.js first reaches group.js and its imports in
// the opposite order. Eager evaluation must reach first.js before group.js.
import { lazy } from './lazy.js'
import './first.js'
import { value } from './group.js'

it('should use eager import order when a require reaches the same group first', () => {
  expect(globalThis.lazyEdgeExecutionOrder).toEqual(['first', 'second'])
  expect(lazy().value).toBe(value)
})
