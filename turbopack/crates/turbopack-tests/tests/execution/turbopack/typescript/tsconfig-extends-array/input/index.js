import { foo } from './imports.ts'

it('resolves `paths` from an array of extended configs', () => {
  // The last config in the array wins, including the configs that it extends.
  expect(foo).toBe('right')
})
