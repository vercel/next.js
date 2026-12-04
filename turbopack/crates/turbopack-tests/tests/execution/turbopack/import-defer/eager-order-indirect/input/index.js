import { log } from './log.js'
// prettier-ignore
import defer * as ns from './module.js'
import './other-module.js'
import './importer.js'

it('should evaluate a module that is also imported eagerly by another module at that position', () => {
  expect(log).toEqual(['other-module', 'module', 'importer'])
})

it('should read the evaluated module through the deferred namespace', () => {
  expect(ns.value).toBe('module-value')
  expect(log).toEqual(['other-module', 'module', 'importer'])
})
