import * as R from 'ramda'
import { pipe } from 'ramda'
import * as T from 'ramda-this'
import { check } from 'ramda-this'

it('should have the correct `this` context', () => {
  expect((0, T.check)()).toBe(false)
  expect(T.check()).toBe(true)
  expect(check()).toBe(false)
})

it('should import only pipe.js when the called export does not use `this`', () => {
  expect(R.pipe()).toBe('pipe')
  expect(pipe()).toBe('pipe')

  const modules = Array.from(__turbopack_modules__.keys())
  expect(modules).toContainEqual(
    expect.stringMatching(/input\/node_modules\/ramda\/pipe/)
  )
  expect(modules).not.toContainEqual(
    expect.stringMatching(/input\/node_modules\/ramda\/index/)
  )
})
