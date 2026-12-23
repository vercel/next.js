// `shared.js` is evaluated before the cycle starts.
import './shared.js'
import './a.js'
import { result } from './c.js'

it('reads an evaluated module through an import that has not started yet', () => {
  expect(result).toBe('shared')
})
