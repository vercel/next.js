import { join } from 'path'
import { nextTestSetup } from 'e2e-utils'
import { registerNavigationHistory } from '../../e2e/app-dir/navigation-history-utils'

describe('app dir - navigation', () => {
  const fixture = nextTestSetup({
    files: join(__dirname, '../../e2e/app-dir/navigation'),
  })
  registerNavigationHistory(fixture)
})
