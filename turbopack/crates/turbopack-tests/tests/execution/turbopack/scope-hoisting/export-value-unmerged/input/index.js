import value, { a } from './value.js'
import * as valueNs from './value.js'
import esModuleValue, { a as esModuleA } from './esmodule-value.js'
import asyncValue from './async-value.js'
import amdValue from './amd.js'

it('should bind the default import to the exported value', () => {
  expect(value).toEqual({ a: 'a' })
  expect(a).toBe('a')
  expect(valueNs.default).toBe(value)
  expect(valueNs.a).toBe('a')
})

it('should use the whole value as default even with __esModule', () => {
  expect(esModuleValue).toEqual({ __esModule: true, default: 'inner', a: 1 })
  expect(esModuleA).toBe(1)
})

it('should export the value as default from async modules', () => {
  expect(asyncValue).toEqual({ async: true })
})

it('should keep the __esModule interop for AMD modules', () => {
  expect(amdValue).toBe('inner')
})

it('should return the raw value from require', () => {
  expect(require('./esmodule-value.js')).toBe(esModuleValue)
  expect(require('./amd.js')).toEqual({
    __esModule: true,
    default: 'inner',
    a: 1,
  })
})
