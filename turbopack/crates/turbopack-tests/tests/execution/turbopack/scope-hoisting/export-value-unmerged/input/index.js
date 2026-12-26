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

it('should return the raw value from require.context', async () => {
  const context = require.context('./context', false, /\.js$/)
  const promise = context('./async-value.js')
  expect(promise).toBe(require('./context/async-value.js'))
  expect(await promise).toEqual({ async: true })
  expect(context('./sync-value.js')).toEqual({ sync: true })
  const ns = await context('./async-esm.js')
  expect(ns.default).toBe('default')
  expect(ns.x).toBe(1)
})

it('should return the raw value from dynamic require expressions', async () => {
  const load = (name) => require(`./context/${name}.js`)
  const promise = load('async-value')
  expect(promise).toBe(require('./context/async-value.js'))
  expect(await promise).toEqual({ async: true })
  expect(load('sync-value')).toEqual({ sync: true })
  const ns = await load('async-esm')
  expect(ns.default).toBe('default')
  expect(ns.x).toBe(1)
})

// An unhandled rejection fails the test, so these also check that a rejected module is reported
// only to its consumers.
it('should reject require of rejected async modules', async () => {
  const promise = require('./async-reject.js')
  expect(require('./async-reject.js')).toBe(promise)
  await expect(promise).rejects.toThrow('async export value rejected')
})

it('should reject async modules depending on rejected async modules', async () => {
  await expect(import('./async-reject-importer.js')).rejects.toThrow(
    'async export value rejected'
  )
})

it('should reject async modules depending on the require() result of rejected async modules', async () => {
  await expect(require('./async-queue-dependent.js')).rejects.toThrow(
    'queued async export value rejected'
  )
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

it('should export the value before creating the namespace', () => {
  const reentrantValue = require('./reentrant-value.js')
  expect(reentrantValue.seen.length).toBeGreaterThan(0)
  expect(reentrantValue.seen[0] === reentrantValue).toBe(true)
})
