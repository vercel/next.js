import { readState } from './pkg'
import './mid'

it('keeps exported initialization in a side-effect-free package', () => {
  expect(readState()).toBe('ready')
})

it('drops a side-effect-only import of a pure module that imports a side-effect-free package', () => {
  const ids = Array.from(__turbopack_modules__.keys())
  expect(ids.filter((id) => id.includes('/input/mid.js'))).toEqual([])
})
