import * as lib from './lib'
import * as sideEffect from './side-effect'
import * as escaped from './escaped'
import * as computed from './computed'

it('narrows static dot and string-literal namespace accesses', () => {
  expect(lib.usedDot()).toBe('dot')
  expect(lib['usedComputed']()).toBe('computed')

  const sources = Array.from(__turbopack_modules__.values())
    .map((factory) => factory.toString())
    .join('\n')
  const marker = ['UNUSED', 'NAMESPACE_EXPORT_MARKER']
    .map((s) => s)
    .join('_')
  expect(sources).not.toContain(marker)
})

it('preserves module side effects while narrowing namespace accesses', () => {
  expect(sideEffect.usedWithSideEffect).toBe('used-with-side-effect')
  expect(sideEffect.events).toEqual(['side-effect-ran'])

  const sources = Array.from(__turbopack_modules__.values())
    .map((factory) => factory.toString())
    .join('\n')
  const marker = ['UNUSED', 'SIDE_EFFECT_EXPORT_MARKER']
    .map((s) => s)
    .join('_')
  expect(sources).not.toContain(marker)
})

it('keeps the full namespace when it escapes or is dynamically indexed', () => {
  expect(Object.keys(escaped).sort()).toEqual(['alpha', 'beta'])
  const read = (key) => computed[key]
  expect(read('first')).toBe('first')
  expect(read('second')).toBe('second')
})
