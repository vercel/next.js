// `umd-pkg` is a CommonJS module, which is never split into fragments. Following
// the reexport chain must not try to select an evaluation fragment of it.
import { umd } from './barrel.js'

it('should follow reexports into a side-effectful CommonJS module', () => {
  expect(umd.name).toBe('umd-pkg')
  expect(globalThis.umdPkgEvaluations).toBe(1)
})
