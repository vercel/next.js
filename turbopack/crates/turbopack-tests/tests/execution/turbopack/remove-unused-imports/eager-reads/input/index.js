import { used as extendsImport } from 'lib/extends-import.js'
import { t as extendsImportExpression } from 'lib/extends-import-expression.js'
import { used as initializerCall } from 'lib/initializer-call.js'
import { used as pureCall } from 'lib/pure-call.js'
import { used as staticBlock } from 'lib/static-block.js'
import { used as staticField } from 'lib/static-field.js'
import { used as computedKey } from 'lib/computed-key.js'
import { used as aliasImport } from 'lib/alias-import.js'
import { used as objectValue } from 'lib/object-value.js'
import { used as iife } from 'lib/iife.js'
import { used as callback } from 'lib/callback.js'
import { used as staticBlockCallback } from 'lib/static-block-callback.js'
import { used as getter } from 'lib/getter.js'
import { used as coercion } from 'lib/coercion.js'
import { used as coercionOperator } from 'lib/coercion-operator.js'
import { used as calledAtTopLevel } from 'lib/called-at-top-level.js'
import { hasModuleFactory } from '../../../__helpers__/module-factories.js'

// Each module reads an import while it is evaluated, from an unused declaration, or calls a function
// using an import. The import must stay: a removed import leaves its binding undefined, and
// evaluating the module would throw.
const modules = {
  'extends-import': extendsImport,
  'extends-import-expression': extendsImportExpression,
  'initializer-call': initializerCall,
  'pure-call': pureCall,
  'static-block': staticBlock,
  'static-field': staticField,
  'computed-key': computedKey,
  'alias-import': aliasImport,
  'object-value': objectValue,
  // Functions created by the declaration that are called while it is evaluated.
  iife,
  callback,
  'static-block-callback': staticBlockCallback,
  getter,
  coercion,
  'coercion-operator': coercionOperator,
  // A function declared with `const`, called by another top level statement.
  'called-at-top-level': calledAtTopLevel,
}

it('evaluates the modules', () => {
  for (const used of Object.values(modules)) {
    expect(used()).toBe('used')
  }
})

it.each(Object.keys(modules))(
  'keeps the import read while the module is evaluated (%s)',
  (name) => {
    expect(hasModuleFactory(`node_modules/lib/${name}-dep.js`)).toBe(true)
  }
)
