import { log } from './log.js'
import { something } from './reexport.js'

it('reads a re-export through a module that replaces its namespace', () => {
  expect(something).toBe('inner')
  expect(log).toEqual(['inner', 'reexport'])
})
