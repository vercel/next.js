import { value } from './caller.js'
import { read } from './callee.js'
import { order } from './order.js'

it('evaluates a required module at the call site in a cycle', () => {
  expect(value).toBe(42)
  expect(read()).toBe(42)
  expect(order).toEqual(['before require', 'callee', 'after require'])
})
