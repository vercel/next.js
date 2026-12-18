import { used as arrowFunction } from 'lib/arrow-function.js'
import { used as functionExpression } from 'lib/function-expression.js'
import { used as objectMethod } from 'lib/object-method.js'
import { used as classDeclaration } from 'lib/class-declaration.js'
import { used as classConstructor } from 'lib/class-constructor.js'
import { used as instanceField } from 'lib/instance-field.js'
import { t as classExpression } from 'lib/class-expression.js'
import { used as defaultFunction } from 'lib/default-function.js'
import { used as defaultClass } from 'lib/default-class.js'
import { used as defaultObject } from 'lib/default-object.js'
import { used as strictEquality } from 'lib/strict-equality.js'
import { hasModuleFactory } from '../../../__helpers__/module-factories.js'

const modules = {
  'arrow-function': arrowFunction,
  'function-expression': functionExpression,
  'object-method': objectMethod,
  'class-declaration': classDeclaration,
  'class-constructor': classConstructor,
  'instance-field': instanceField,
  'class-expression': classExpression,
  'default-function': defaultFunction,
  'default-class': defaultClass,
  'default-object': defaultObject,
  'strict-equality': strictEquality,
}

it('keeps the used exports working', () => {
  for (const used of Object.values(modules)) {
    expect(used()).toBe('used')
  }
})

// Each import is only read inside a function body of an unused declaration, so it is never read
// while the module is evaluated.
it.each(Object.keys(modules))(
  'removes the import only used by an unused declaration (%s)',
  (name) => {
    expect(hasModuleFactory(`node_modules/lib/${name}-dep.js`)).toBe(false)
  }
)
