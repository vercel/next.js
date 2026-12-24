import { existing, missingClassName } from './style.module.css'

it('reports importing a class that does not exist and leaves it undefined', () => {
  expect(existing).toMatch(/_existing$/)
  expect(missingClassName).toBeUndefined()
})
