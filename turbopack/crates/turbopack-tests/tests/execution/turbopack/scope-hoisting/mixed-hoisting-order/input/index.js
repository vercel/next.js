import { log } from './log.js'
import './other-module.js'
import './module.js'

function lazy() {
  return require('./module.js')
}

it('should evaluate a module that is also required at the position of its import', () => {
  expect(log).toEqual(['other-module', 'module'])
  expect(lazy().value).toBe('module-value')
})
