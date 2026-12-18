import { used as extendsClassDeclaration } from 'lib/extends-class-declaration.js'
import { t as extendsClassExpression } from 'lib/extends-class-expression.js'
import { used as alias } from 'lib/alias.js'
import { hasModuleFactory } from '../../../../__helpers__/module-factories.js'

const modules = {
  'extends-class-declaration': extendsClassDeclaration,
  'extends-class-expression': extendsClassExpression,
  alias,
}

it('keeps the used exports working', () => {
  for (const used of Object.values(modules)) {
    expect(used()).toBe('used')
  }
})

// An unused declaration reads a local binding while the module is evaluated (`extends Base`,
// `= impl`), but reading it runs none of the local's code. The import is only used inside that
// local's function body.
it.each(Object.keys(modules))(
  'removes the import only used through an unused local alias (%s)',
  (name) => {
    expect(hasModuleFactory(`node_modules/lib/${name}-dep.js`)).toBe(false)
  }
)
