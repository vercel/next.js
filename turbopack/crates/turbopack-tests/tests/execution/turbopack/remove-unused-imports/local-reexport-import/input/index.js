import { used, viaLocal, usedReexport, usedNamespace } from './a.js'
import { hasModuleFactory } from '../../../__helpers__/module-factories.js'

it('keeps re-exported imports that are used', () => {
  expect(used()).toBe('used')
  expect(globalThis.usedBundled).toBe(true)
  expect(hasModuleFactory('library/used.js')).toBe(true)

  expect(usedNamespace.usedNamespaceDep()).toBe('used-namespace')
  expect(globalThis.usedNamespaceBundled).toBe(true)
  expect(hasModuleFactory('library/used-namespace.js')).toBe(true)
})

it('keeps imports used by either a local export or a re-export', () => {
  // Used by the used `viaLocal`, re-exported as the unused `unusedReexport`.
  expect(viaLocal()).toBe('local-used')
  expect(globalThis.localUsedBundled).toBe(true)
  expect(hasModuleFactory('library/local-used.js')).toBe(true)

  // Used by the unused `unusedLocal`, re-exported as the used `usedReexport`.
  expect(usedReexport()).toBe('reexport-used')
  expect(globalThis.reexportUsedBundled).toBe(true)
  expect(hasModuleFactory('library/reexport-used.js')).toBe(true)
})

it('removes imports that are only re-exported through unused exports', () => {
  // These are re-exported through `export { ... }` but never imported.
  expect(globalThis.plainBundled).toBeUndefined()
  expect(hasModuleFactory('library/plain.js')).toBe(false)
  expect(globalThis.aliasedBundled).toBeUndefined()
  expect(hasModuleFactory('library/aliased.js')).toBe(false)
  expect(globalThis.defaultBundled).toBeUndefined()
  expect(hasModuleFactory('library/default.js')).toBe(false)
  expect(globalThis.unusedNamespaceBundled).toBeUndefined()
  expect(hasModuleFactory('library/unused-namespace.js')).toBe(false)
})

it('still evaluates side effects of modules whose re-export is unused', () => {
  expect(globalThis.effectEvaluated).toBe(true)
})
