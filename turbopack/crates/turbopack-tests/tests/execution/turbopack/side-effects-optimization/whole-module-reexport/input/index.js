import * as namespace from './namespaced.js'
import { value } from './named.js'

it('should run the body of a required module that re-exports', () => {
  expect(require('./required.js').value).toBe('value')
  expect(globalThis.requiredRan).toBe(true)
})

it('should run the body of a module whose namespace object is used', () => {
  expect(Object.keys(namespace)).toEqual(['value'])
  expect(globalThis.namespacedRan).toBe(true)
})

it('should run the body of a dynamically imported module used as a whole', async () => {
  const dynamic = await import('./dynamic.js')
  expect(Object.keys(dynamic)).toEqual(['value'])
  expect(globalThis.dynamicRan).toBe(true)
})

it('should skip the body when only a re-export is imported by name', () => {
  expect(value).toBe('value')
  expect(globalThis.namedRan).toBeUndefined()
})
