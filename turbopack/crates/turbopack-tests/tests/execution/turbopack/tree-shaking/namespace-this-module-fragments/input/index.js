import * as lib from './lib'
import { getThis as namedGetThis } from './lib'
import * as barrel from './barrel'
import * as shaken from './shaken'

it('preserves full exports namespace as this with module fragments and no scope hoisting', () => {
  expect(lib.read()).toBe(42)
  expect(lib['read']()).toBe(42)
  expect(barrel.readFromThis()).toBe('barrel-sibling')
  expect(namedGetThis()).toBe(undefined)
  // prettier-ignore
  expect((0, lib.getThis)()).toBe(undefined)
})

it('still prunes unused fragments when calling non-this exports', () => {
  expect(shaken.pure()).toBe('pure')

  const sources = Array.from(__turbopack_modules__.values())
    .map((factory) => factory.toString())
    .join('\n')
  expect(sources).not.toContain('UNUSED_' + 'THIS_SIBLING_MARKER')
})
