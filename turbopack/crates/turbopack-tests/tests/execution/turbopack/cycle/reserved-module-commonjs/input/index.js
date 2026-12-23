import { log } from './log.js'
import { target } from './a.js'
import { required, cachedBefore, cachedAfter } from './requirer.js'

it('evaluates a reserved module when it is required', () => {
  expect(log).toEqual(['target', 'cycle', 'a'])
  expect(required).toBe(target)
  expect(required.value).toBe(42)
})

it('does not expose a reserved module in require.cache', () => {
  expect(cachedBefore).toEqual([false, undefined, false])
  expect(cachedAfter[0]).toBe(true)
  expect(cachedAfter[1].exports).toBe(target)
  expect(cachedAfter[2]).toBe(true)
})
