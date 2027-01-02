import { foo } from './imports.ts'

it('does not hang on a circular `extends`', () => {
  expect(foo).toBe('foo')
})
