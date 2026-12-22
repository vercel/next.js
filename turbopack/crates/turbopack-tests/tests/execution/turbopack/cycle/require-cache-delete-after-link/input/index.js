import { log } from './log.js'
import * as first from './target.js'
import { target, readInstance } from './a.js'

it('uses the new instance of a module deleted from require.cache after it was linked', () => {
  expect(log).toEqual(['target', 'delete', 'target', 'a'])
  expect(first.instance).toBe(1)
  expect(readInstance()).toBe(2)
  expect(target).not.toBe(first)
})
