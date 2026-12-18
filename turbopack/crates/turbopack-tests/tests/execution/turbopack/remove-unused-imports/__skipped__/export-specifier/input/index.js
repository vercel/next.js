import { used as exportFunction } from 'lib/export-function.js'
import { used as exportList } from 'lib/export-list.js'
import { t as exportListAliased } from 'lib/export-list-aliased.js'
import { reexported } from 'lib/reexport-used.js'
import { hasModuleFactory } from '../../../../__helpers__/module-factories.js'

function isBundled(name) {
  return hasModuleFactory(`node_modules/lib/${name}-dep.js`)
}

const modules = {
  'export-function': exportFunction,
  'export-list': exportList,
  'export-list-aliased': exportListAliased,
}

it('keeps the used exports working', () => {
  for (const used of Object.values(modules)) {
    expect(used()).toBe('used')
  }
})

it.each(Object.keys(modules))(
  'removes the import only used by unused exports (%s)',
  (name) => {
    expect(isBundled(name)).toBe(false)
  }
)

it('keeps an import exported through an export list when the export is used', () => {
  expect(reexported()).toBe('reexport-used')
  expect(isBundled('reexport-used')).toBe(true)
})
