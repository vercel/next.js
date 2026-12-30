// x.js calls `require('./group.js')` while it is evaluated, so group.js and its
// imports run before the later eager imports below, even though the require()
// is a lazy (non-hoisted) edge and nothing here is a cycle.
import './x.js'
import './first.js'
import { value } from './group.js'

it('should evaluate a top-level require() subtree when the require() runs', () => {
  expect(globalThis.lazyEdgeTopLevelRequireOrder).toEqual([
    'x:before-require',
    'second',
    'first',
    'group',
    'x:after-require',
  ])
  expect(value).toBe('group-value')
})
