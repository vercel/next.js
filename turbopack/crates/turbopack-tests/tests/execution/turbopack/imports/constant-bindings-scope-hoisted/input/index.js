// `a.js` and `b.js` are merged into this module. `dep.js` is also imported by the async `lazy.js`,
// which keeps it out of their merge group, so both capture the same exports of it into the
// shared scope.
import { readA, callA } from './a.js'
import { readB, callB } from './b.js'

it('reads a captured constant in every merged module', () => {
  expect(readA()).toBe(1)
  expect(readB()).toBe(1)
})

it('calls a captured function in every merged module', () => {
  expect(callA()).toBe('f')
  expect(callB()).toBe('f')
})

it('captures the same exports in a separate chunk group', async () => {
  const { lazy } = await import('./lazy.js')
  expect(lazy()).toBe('1f')
})
