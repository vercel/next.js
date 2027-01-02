import { otherLocal } from '../../direct-eval/input/other.js'
import { readLocal, readNested } from './direct.js'
import { indirect } from '../../direct-eval/input/indirect.js'
import { hasModuleFactory } from '../../../__helpers__/module-factories.js'

const local = 'index'

it('does not merge fragments containing direct eval', () => {
  expect(readLocal()).toBe('direct')
  expect(readNested()).toBe('direct')
  expect(otherLocal).toBe('other')
  expect(local).toBe('index')
  expect(hasModuleFactory('direct.js')).toBe(true)
})

it('still merges fragments containing only indirect eval', () => {
  expect(indirect).toEqual([1, 2, 3, 'indirect'])
  expect(hasModuleFactory('indirect.js')).toBe(false)
})
