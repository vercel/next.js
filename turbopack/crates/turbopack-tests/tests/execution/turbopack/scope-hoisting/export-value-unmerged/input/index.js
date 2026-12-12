import value, { a } from './value.js'
import * as valueNs from './value.js'
import esModuleValue, { a as esModuleA } from './esmodule-value.js'
import asyncValue from './async-value.js'
import * as asyncValueNs from './async-value.js'
import pendingRequire from './cjs-requirer.js'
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
  expect(asyncValueNs.default).toBe(asyncValue)
  expect(asyncValueNs.async).toBe(true)
})

it('should return the raw value from require of async modules', async () => {
  const promise = require('./async-value.js')
  expect(promise).toBeInstanceOf(Promise)
  expect(require('./async-value.js')).toBe(promise)
  expect(await promise).toBe(asyncValue)
})

it('should return the raw value from require of pending async modules', async () => {
  expect(pendingRequire).toBeInstanceOf(Promise)
  expect(await pendingRequire).toEqual({ pending: true })
})

it('should keep returning the namespace from require of async ES modules', async () => {
  const ns = await require('./async-esm.js')
  expect(ns.default).toBe('default')
  expect(ns.x).toBe(1)
})

it('should return a namespace with the value as default from import() of async modules', async () => {
  const ns = await import('./async-value.js')
  expect(ns.default).toBe(asyncValue)
  expect(ns.async).toBe(true)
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
