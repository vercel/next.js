import { join } from 'path'
import { nextTestSetup } from 'e2e-utils'
import { registerNestedNavigationTests } from '../../e2e/app-dir/navigation-nested-utils'

describe('app dir - navigation', () => {
  const { next } = nextTestSetup({
    files: join(__dirname, '../../e2e/app-dir/navigation'),
  })
  registerNestedNavigationTests(next)
})
