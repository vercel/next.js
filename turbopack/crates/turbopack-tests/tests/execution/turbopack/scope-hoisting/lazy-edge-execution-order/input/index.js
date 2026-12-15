import { hasModuleFactory } from '../../../__helpers__/module-factories.js'

// Traversing the require in lazy.js first reaches group.js and its imports in
// the opposite order. Eager evaluation must reach first.js before group.js.
import { lazy, loadLazyOnly } from './lazy.js'
import './first.js'
import { value } from './group.js'

it('should use eager import order without giving up scope hoisting through lazy requires', () => {
  expect(globalThis.lazyEdgeExecutionOrder).toEqual(['first', 'second'])
  expect(lazy().value).toBe(value)

  expect(globalThis.lazyOnlyEvaluations).toBeUndefined()
  expect(loadLazyOnly().read()).toEqual({ source: 'lazy-only-child' })
  expect(globalThis.lazyOnlyEvaluations).toBe(1)

  // Runtime behavior alone also passes if the merge traversal drops the edge
  // and emits the two modules separately. Check that it actually merged them.
  expect(hasModuleFactory('lazy-only.js')).toBe(true)
  expect(hasModuleFactory('lazy-only-child.js')).toBe(false)
})
