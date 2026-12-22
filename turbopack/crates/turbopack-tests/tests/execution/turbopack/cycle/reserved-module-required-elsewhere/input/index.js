import { log } from './log.js'
import { nsFromCycle } from './a.js'
import { nsFromOther } from './other.js'

it('evaluates a module reserved by a cycle module once, with one namespace', () => {
  expect(log).toEqual(['target', 'other', 'cycle', 'a'])
  expect(nsFromCycle).toBe(nsFromOther)
  expect(nsFromCycle.value).toBe(42)
})
