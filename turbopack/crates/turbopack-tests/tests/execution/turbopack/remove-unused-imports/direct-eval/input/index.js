import { used as topLevel } from 'lib/top-level.js'
import { used as inFunction } from 'lib/in-function.js'
import { used as indirect } from 'lib/indirect.js'
import { hasModuleFactory } from '../../../__helpers__/module-factories.js'

it('evaluates the modules', () => {
  expect(topLevel()).toBe('used')
  expect(inFunction()).toBe('used')
  expect(indirect()).toBe('used')
})

// A direct eval can call any function in the module, so the module's imports must stay.
it.each(['top-level', 'in-function'])(
  'keeps the imports of a module with a direct eval (%s)',
  (name) => {
    expect(hasModuleFactory(`node_modules/lib/${name}-dep.js`)).toBe(true)
  }
)

it('removes unused imports of a module with only an indirect eval', () => {
  expect(hasModuleFactory('node_modules/lib/indirect-dep.js')).toBe(false)
})
