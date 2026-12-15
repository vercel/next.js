import { name as identName } from './ident.js'
import { name as declNamedName } from './decl-named.js'
import { name as declAnonymousName } from './decl-anonymous.js'
import { name as fnExprName } from './fn-expr.js'
import { name as arrowName } from './arrow.js'
import { name as eagerCallName } from './eager-call.js'
import { name as eagerImportName } from './eager-import.js'
import used from './used.js'
import { hasModuleFactory } from '../../../__helpers__/module-factories.js'

it('keeps imports used by a used default export', () => {
  expect(used()).toBe('used')
  expect(globalThis.usedBundled).toBe(true)
  expect(hasModuleFactory('library/used.js')).toBe(true)
})

it('removes imports only used by an unused lazy default export', () => {
  expect([
    identName,
    declNamedName,
    declAnonymousName,
    fnExprName,
    arrowName,
  ]).toEqual(['ident', 'decl-named', 'decl-anonymous', 'fn-expr', 'arrow'])

  // `export default ident` for a local function
  expect(globalThis.identBundled).toBeUndefined()
  expect(hasModuleFactory('library/ident.js')).toBe(false)
  // `export default function declNamed() {}`
  expect(globalThis.declNamedBundled).toBeUndefined()
  expect(hasModuleFactory('library/decl-named.js')).toBe(false)
  // `export default function () {}`
  expect(globalThis.declAnonymousBundled).toBeUndefined()
  expect(hasModuleFactory('library/decl-anonymous.js')).toBe(false)
  // `export default (function () {})`
  expect(globalThis.fnExprBundled).toBeUndefined()
  expect(hasModuleFactory('library/fn-expr.js')).toBe(false)
  // `export default () => {}`
  expect(globalThis.arrowBundled).toBeUndefined()
  expect(hasModuleFactory('library/arrow.js')).toBe(false)
})

it('keeps imports read when an unused default export is evaluated', () => {
  // `export default eagerCallDep()`
  expect(eagerCallName).toBe('eager-call')
  expect(globalThis.eagerCallBundled).toBe(true)
  expect(hasModuleFactory('library/eager-call.js')).toBe(true)
  // `export default eagerImportDep`
  expect(eagerImportName).toBe('eager-import')
  expect(globalThis.eagerImportBundled).toBe(true)
  expect(hasModuleFactory('library/eager-import.js')).toBe(true)
})
