import { count, getState, state } from './esm'
import * as esm from './esm'

it('should not allow to modify exports', () => {
  const initialState = getState()
  expect(getState()).toBe(state)
  expect(() => (esm.state = { not: 'allowed' })).toThrow()
  expect(() => (esm.newExport = { not: 'allowed' })).toThrow()
  expect(() => (esm['state'] = { not: 'allowed' })).toThrow()
  // prettier-ignore
  expect(() => ((esm.state) = { not: 'allowed' })).toThrow()
  expect(() => (esm.count = 1)).toThrow()
  expect(() => (esm['count'] = 1)).toThrow()
  expect(() => esm.count++).toThrow()
  expect(() => delete esm.count).toThrow()
  expect(() => delete esm?.count).toThrow()
  expect(() => ({ a: esm.count } = { a: 1 })).toThrow()
  expect(() => ([esm.count] = [1])).toThrow()
  expect(() => {
    for (esm.count of [1]) {
    }
  }).toThrow()
  expect(getState()).toBe(initialState)
  expect(state).toBe(initialState)
  expect(esm.state).toBe(initialState)
  expect(count).toBe(0)
  expect(esm.count).toBe(0)
})
