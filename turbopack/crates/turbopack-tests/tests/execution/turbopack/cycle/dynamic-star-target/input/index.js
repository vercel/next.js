import { dynamicValue } from './star.js'
import * as star from './star.js'

it('reads dynamic star re-exports, which replace the namespace', () => {
  expect(dynamicValue).toBe('dynamic')
  expect(star.own).toBe('own')
  expect(Object.keys(star).sort()).toEqual(['dynamicValue', 'own'])
})
