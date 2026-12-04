// `lazy.js` is traversed first, so `module.js` (and `log.js`) are first reached through its
// `import defer`, which is only evaluated later.
import { readValue } from './lazy.js'
import { log } from './log.js'
import './other-module.js'
import './module.js'

it('should evaluate a module that is first reached through an import defer at the position of its import', () => {
  expect(log).toEqual(['other-module', 'module'])
  expect(readValue()).toBe('module-value')
  expect(log).toEqual(['other-module', 'module'])
})
