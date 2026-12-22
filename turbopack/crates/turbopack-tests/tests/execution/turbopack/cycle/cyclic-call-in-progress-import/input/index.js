import './a.js'
import { viaConstant } from './c.js'

it('reads a live binding through a module whose import is still in progress', () => {
  expect(viaConstant).toBe(1)
})
