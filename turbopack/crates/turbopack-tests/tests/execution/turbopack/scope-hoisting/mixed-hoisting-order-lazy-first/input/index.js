// `lazy.js` is traversed first, so `module.js` (and `log.js`) are first reached through its
// `require()`, which is only executed later.
import { lazy } from './lazy.js'
import { log } from './log.js'
import './other-module.js'
import './module.js'

it('should evaluate a module that is first reached through a require() at the position of its import', () => {
  expect(log).toEqual(['other-module', 'module'])
  expect(lazy().value).toBe('module-value')
})
