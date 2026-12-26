import { helper } from 'conditional-package'
import { helper as ordered } from 'conditional-package/ordered'
import { helper as internal } from '#internal'

it('shares the webpack export between import and require', () => {
  expect(helper()).toBe('webpack')
  expect(require('conditional-package').helper).toBe(helper)
})

it('applies the webpack condition to package imports', () => {
  expect(internal()).toBe('webpack')
  expect(require('#internal').helper).toBe(helper)
})

it('respects earlier conditions and preserves the default fallback', () => {
  expect(ordered()).toBe('fallback')
  expect(require('conditional-package/ordered').helper()).toBe('fallback')
  expect(require('conditional-package/without-webpack').helper()).toBe(
    'fallback'
  )
})
