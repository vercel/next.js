import { used, kept } from './a.js'
import { hasModuleFactory } from '../../../__helpers__/module-factories.js'

it('keeps imports used by used exports of a local export list', () => {
  expect(used()).toBe('used')
  expect(globalThis.usedBundled).toBe(true)
  expect(hasModuleFactory('library/used.js')).toBe(true)

  // `keptDep` is used by the unused `unusedKept`, but also exported directly
  // as the used `kept`.
  expect(kept()).toBe('kept')
  expect(globalThis.keptBundled).toBe(true)
  expect(hasModuleFactory('library/kept.js')).toBe(true)
})

it('removes imports only used by unused exports of a local export list', () => {
  // `unused` and `renamed` are exported through `export { ... }` but never
  // imported, so their dependencies are not needed.
  expect(globalThis.unusedBundled).toBeUndefined()
  expect(hasModuleFactory('library/unused.js')).toBe(false)
  expect(globalThis.aliasedBundled).toBeUndefined()
  expect(hasModuleFactory('library/aliased.js')).toBe(false)
})
