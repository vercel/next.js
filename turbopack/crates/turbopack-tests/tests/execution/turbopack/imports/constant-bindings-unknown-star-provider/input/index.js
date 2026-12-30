// `barrel.x` must not be resolved through the `export *` of `./esm.js` alone: the earlier
// `export *` of a module that doesn't describe its exports might provide it. It must not share a
// captured binding with the direct `esm.x` import.
import { x, onlyCjs } from './barrel.js'
import * as barrel from './barrel.js'
import { x as esmX } from './esm.js'

it('reads names from an export * of a module without described exports', () => {
  expect(esmX).toBe('esm')
  expect(x).toBe('esm')
  expect(barrel.x).toBe('esm')
  expect(onlyCjs).toBe('only-cjs')
  expect(barrel.onlyCjs).toBe('only-cjs')
})
