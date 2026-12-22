// Entering through `a.js` makes `c.js` evaluate while `a.js` is still in progress.
import './a.js'
import { readResult, callResult } from './c.js'

it('reads an imported constant from a function called by a cyclic importer', () => {
  expect(readResult).toBe(1)
})

it('calls an imported function from a function called by a cyclic importer', () => {
  expect(callResult).toBe('f')
})
