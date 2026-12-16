import { log } from './log.js'
// prettier-ignore
import defer * as ns from './module.js'
import './other-module.js'
import './module.js'

it('should evaluate a module that is also imported eagerly at the position of the eager import', () => {
  expect(log).toEqual(['other-module', 'module'])
})

it('should still read the module through the deferred namespace', () => {
  expect(ns.value).toBe('module-value')
  expect(Object.prototype.toString.call(ns)).toBe('[object Deferred Module]')
  expect(log).toEqual(['other-module', 'module'])
})
