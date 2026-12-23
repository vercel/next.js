import { log } from './log.js'
import './a.js'

it('evaluates imports of cycle modules in source order', () => {
  expect(log).toEqual(['d', 'b', 'c', 'a'])
})
