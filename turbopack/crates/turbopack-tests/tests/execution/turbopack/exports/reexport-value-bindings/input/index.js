import * as mixed from './mixed.js'

it('registers a re-exported constant as a value', () => {
  // The re-export resolves to a constant binding of `module.js`, so `mixed.js` can hold its value
  // instead of reading it through `module.js`'s namespace on every access.
  expect(Object.getOwnPropertyDescriptor(mixed, 'constant')).toEqual({
    configurable: false,
    enumerable: true,
    value: 'constant',
    writable: false,
  })
  expect(mixed.local).toBe('local')
})

it('keeps a getter for a re-exported live binding', () => {
  expect(Object.getOwnPropertyDescriptor(mixed, 'live')).toHaveProperty('get')
  expect(mixed.live).toBe('initial')
  mixed.setLive('updated')
  expect(mixed.live).toBe('updated')
})
