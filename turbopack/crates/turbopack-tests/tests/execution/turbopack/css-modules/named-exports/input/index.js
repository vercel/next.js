import styles from './namespace.module.css'
import * as namespace from './namespace.module.css'
import defaultOnly from './default-only.module.css'
import { default as defaultOnlyAlias } from './default-only.module.css'
import * as defaultOnlyNamespace from './default-only.module.css'
import {
  usedComposedClassName,
  'used-dashed-class-name' as usedDashedClassName,
} from './named.module.css'
import { moduleIds } from '../../../__helpers__/module-factories.js'
import { readCssChunks } from '../../../__helpers__/css.js'

// The ids of the generated JavaScript facade and of the module that holds the stylesheet.
function factoryIds(file) {
  const ids = moduleIds(file)
  return {
    facades: ids.filter((id) => id.includes('css module facade')),
    holders: ids.filter((id) => !id.includes('css module facade')),
  }
}

function facadeCode(file) {
  const { facades } = factoryIds(file)
  expect(facades).toHaveLength(1)
  return __turbopack_modules__.get(facades[0]).toString()
}

// A generated class name, e.g. `abc123_base`.
const ownClassName = /^\w+_base$/

it('keeps the default export as the object of all class names', () => {
  expect(Object.keys(styles).sort()).toEqual(
    ['__esModule', 'base', 'composed', 'default', 'foo-bar'].sort()
  )
  expect(styles.base).toMatch(ownClassName)
  expect(styles.composed.split(' ')).toEqual([
    expect.stringMatching(/_composed$/),
    styles.base,
  ])
  expect(styles['foo-bar']).toMatch(/_foo-bar$/)
  // A `default` class doesn't replace the default export.
  expect(styles.default).toMatch(/_default$/)
  expect(styles.__esModule).toMatch(/__esModule$/)
})

it('exports every class name as a named export, except `default` and `__esModule`', () => {
  expect(namespace.default).toBe(styles)
  expect(namespace.base).toBe(styles.base)
  expect(namespace.composed).toBe(styles.composed)
  expect(namespace['foo-bar']).toBe(styles['foo-bar'])
  expect(Object.keys(namespace).sort()).toEqual(
    ['base', 'composed', 'default', 'foo-bar'].sort()
  )
  // Like the namespace of other ES modules, the keys are in sorted order.
  expect(Object.keys(namespace)).toEqual([
    'base',
    'composed',
    'default',
    'foo-bar',
  ])
})

it('returns the namespace from require()', () => {
  const required = require('./namespace.module.css')
  expect(required.default).toBe(styles)
  expect(required.base).toBe(styles.base)
  expect(required['foo-bar']).toBe(styles['foo-bar'])
})

it('keeps the class map as the default export when there are `default` and `__esModule` classes', () => {
  // A CommonJS-style class map with an `__esModule` key used to make the `.default` class the
  // default export.
  expect(typeof styles).toBe('object')
  expect(namespace.default).toBe(styles)
  expect(require('./namespace.module.css').default).toBe(styles)
  expect(styles.default).toMatch(/_default$/)
})

it('keeps the class map as the default export when there is a `default` class', () => {
  expect(Object.keys(defaultOnly).sort()).toEqual(['a', 'default'])
  expect(defaultOnly.default).toMatch(/_default$/)
  expect(defaultOnly.a).toMatch(/_a$/)
  expect(defaultOnlyNamespace.default).toBe(defaultOnly)
  expect(defaultOnlyAlias).toBe(defaultOnly)
  expect(Object.keys(defaultOnlyNamespace)).toEqual(['a', 'default'])
  const required = require('./default-only.module.css')
  expect(required.default).toBe(defaultOnly)
  expect(required.default.default).toBe(defaultOnly.default)
  expect(required.a).toBe(defaultOnly.a)
})

it('supports named imports, including string names and composed classes', () => {
  expect(usedComposedClassName.split(' ')).toEqual([
    expect.stringMatching(/_usedComposedClassName$/),
    expect.stringMatching(/_usedBaseClassName$/),
  ])
  expect(usedDashedClassName).toMatch(/_used-dashed-class-name$/)
})

it('merges a CSS module that is only used through named imports into its importer', () => {
  const { facades, holders } = factoryIds('named.module.css')
  expect(facades).toEqual([])
  // The module holding the stylesheet stays, for the CSS rules.
  expect(holders).toHaveLength(1)
})

it('creates each class string once when both named exports and the default are used', () => {
  const code = facadeCode('namespace.module.css')
  for (const value of [styles.base, styles.composed, styles['foo-bar']]) {
    expect(code.split(JSON.stringify(value)).length - 1).toBe(1)
  }
})

it('keeps the CSS rules of classes whose exports are unused', () => {
  const css = readCssChunks(import.meta.url).join('\n')
  expect(css).toMatch(/\.\w+_unusedClassName \{/)
})
