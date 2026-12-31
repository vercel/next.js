import './order-start.js'
import './side-effect.js'
import './order-end.js'
import defaultOnly from './default-only.js'
import proxy from './proxy.js'
import data from './data.json'
import { a as named } from './named.js'
import { a as reexportedNamed } from './reexport-named.js'
import { value as reexportedDefault } from './reexport-default.js'
import * as namespace from './namespace.js'
import required from './required.js'
import imported from './imported.js'
import {
  bundledCode,
  hasModuleFactory,
} from '../../../__helpers__/module-factories.js'

// Whether the merged module at `file` registers its value under its module id.
function isRegistered(file) {
  return Array.from(
    bundledCode().matchAll(/\.v\(\w+, "([^"]+)"\)/g),
    (match) => match[1].split(' ')[0]
  ).some((path) => path.endsWith(`/input/${file}`))
}

it('should not register a value that is only used through its default export', () => {
  expect(defaultOnly).toEqual({ a: 'default-only' })
  expect(hasModuleFactory('default-only.js')).toBe(false)
  expect(isRegistered('default-only.js')).toBe(false)
})

it('should not enumerate the properties of a value that is not registered', () => {
  expect(proxy.a).toBe('proxy')
  expect(globalThis.__exportValueProxyLog).toEqual(['evaluate'])
  expect(hasModuleFactory('proxy.js')).toBe(false)
})

it('should not register a value that is only re-exported as default', () => {
  expect(reexportedDefault).toEqual({ a: 'default-reexported' })
  expect(hasModuleFactory('default-reexported.js')).toBe(false)
  expect(isRegistered('default-reexported.js')).toBe(false)
})

it('should not register JSON that is only used through its default export', () => {
  expect(data).toEqual({ a: 'json' })
  expect(hasModuleFactory('data.json')).toBe(false)
  expect(isRegistered('data.json')).toBe(false)
})

it('should evaluate a value that is only imported for its side effects', () => {
  expect(globalThis.__exportValueOrder).toEqual(['start', 'value', 'end'])
  expect(hasModuleFactory('side-effect.js')).toBe(false)
  expect(isRegistered('side-effect.js')).toBe(false)
})

it('should register a value when a named export is imported', () => {
  expect(named).toBe('named')
  expect(hasModuleFactory('named.js')).toBe(false)
  expect(isRegistered('named.js')).toBe(true)
})

it('should register a value when a named export is re-exported', () => {
  expect(reexportedNamed).toBe('named-reexported')
  expect(hasModuleFactory('named-reexported.js')).toBe(false)
  expect(isRegistered('named-reexported.js')).toBe(true)
})

it('should register a value when its namespace object is used', () => {
  const ns = Object(namespace)
  expect(ns.default).toEqual({ a: 'namespace' })
  expect(ns.a).toBe('namespace')
  expect(hasModuleFactory('namespace.js')).toBe(false)
  expect(isRegistered('namespace.js')).toBe(true)
})

it('should keep the value available to require()', () => {
  expect(required).toEqual({ a: 'required' })
  expect(require('./required.js')).toBe(required)
  expect(hasModuleFactory('required.js') || isRegistered('required.js')).toBe(
    true
  )
})

it('should keep the value available to import()', async () => {
  const ns = await import('./imported.js')
  expect(imported).toEqual({ a: 'imported' })
  expect(ns.default).toBe(imported)
  expect(ns.a).toBe('imported')
  expect(hasModuleFactory('imported.js') || isRegistered('imported.js')).toBe(
    true
  )
})
