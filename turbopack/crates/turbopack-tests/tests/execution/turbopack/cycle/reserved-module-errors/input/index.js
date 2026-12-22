import { log } from './log.js'

it('rethrows the error of a linked module and keeps later imports usable', () => {
  expect(() => require('./a.js')).toThrow('from throws.js')
  expect(log).toEqual(['throws'])

  // The factory ran once, and its error is cached.
  expect(() => require('./throws.js')).toThrow('from throws.js')
  expect(() => require('./a.js')).toThrow('from throws.js')
  expect(log).toEqual(['throws'])

  // `after.js` was linked by `a.js`, but never evaluated.
  expect(require('./after.js').value).toBe('after')
  expect(log).toEqual(['throws', 'after'])
})
