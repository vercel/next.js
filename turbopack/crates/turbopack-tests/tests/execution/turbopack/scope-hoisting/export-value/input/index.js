import value, { a, b } from './value.js'
import * as valueNs from './value.js'
import esModuleValue, { a as esModuleA } from './esmodule-value.js'
import * as esModuleNs from './esmodule-value.js'
import contextValue from './context-value.js'
import greet from './fn-value.js'
import codegenValue from './codegen-value.js'
import nested from './nested.js'
import double from './double.js'
import shadowed from './shadowed.js'
import sloppy from './sloppy.js'
import cjsBindings from './cjs-bindings.js'
import returnValue from './return-value.js'
import { hasModuleFactory } from '../../../__helpers__/module-factories.js'

it('should bind the default import to the exported value', () => {
  expect(value).toEqual({ a: 'a', b: 'b' })
  expect(contextValue).toBe('context')
  expect(greet('you')).toBe('hi you')
})

it('should keep named and namespace imports reading the value', () => {
  expect(a).toBe('a')
  expect(b).toBe('b')
  expect(valueNs.default).toBe(value)
  expect(valueNs.a).toBe('a')
  expect(valueNs.b).toBe('b')
})

it('should use the whole value as default even with __esModule', () => {
  expect(esModuleValue).toEqual({ __esModule: true, default: 'inner', a: 1 })
  expect(esModuleA).toBe(1)
  expect(esModuleNs.default).toBe(esModuleValue)
  expect(esModuleNs.a).toBe(1)
})

it('should merge modules with a single top-level export value statement', () => {
  expect(hasModuleFactory('value.js')).toBe(false)
  expect(hasModuleFactory('esmodule-value.js')).toBe(false)
  expect(hasModuleFactory('context-value.js')).toBe(false)
  expect(hasModuleFactory('fn-value.js')).toBe(false)
})

it('should merge modules whose exported value is rewritten by code generation', async () => {
  expect(codegenValue.dep).toEqual({ dep: true })
  expect(codegenValue.dep).toBe(require('./codegen-dep.js'))
  expect(codegenValue.resolved).toBe(require.resolve('./codegen-dep.js'))
  const loaded = await codegenValue.load()
  expect(loaded.default).toBe(codegenValue.dep)
  expect(hasModuleFactory('codegen-value.js')).toBe(false)
})

it('should not merge other export value shapes', () => {
  expect(nested).toBe('nested')
  expect(double).toBe('second')
  expect(globalThis.__exportValueShadowed).toBe('shadowed')
  expect(shadowed).toEqual({})
  expect(hasModuleFactory('nested.js')).toBe(true)
  expect(hasModuleFactory('double.js')).toBe(true)
  expect(hasModuleFactory('shadowed.js')).toBe(true)
})

it('should not merge modules that are not strict', () => {
  expect(sloppy).toBe('sloppy')
  expect(hasModuleFactory('sloppy.js')).toBe(true)
})

it('should not merge modules using CommonJS module bindings', () => {
  expect(cjsBindings).toEqual({ cjs: true })
  expect(hasModuleFactory('cjs-bindings.js')).toBe(true)
})

it('should return undefined from the export value helper', () => {
  expect(returnValue).toBe('returned')
  expect(globalThis.__exportValueReturn).toBeUndefined()
  expect('__exportValueReturn' in globalThis).toBe(true)
})

it('should return the raw value from require', () => {
  const required = require('./required.js')
  expect(required).toEqual({ required: true })
})

it('should return a namespace with the value as default from import()', async () => {
  const ns = await import('./dynamic.js')
  expect(ns.default).toEqual({ __esModule: true, default: 'inner' })
})
