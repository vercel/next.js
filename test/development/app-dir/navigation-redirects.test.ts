import { join } from 'path'
import { nextTestSetup } from 'e2e-utils'
import { registerNavigationRedirects } from '../../e2e/app-dir/navigation-redirects-utils'

describe('app dir - navigation', () => {
  const fixture = nextTestSetup({
    files: join(__dirname, '../../e2e/app-dir/navigation'),
  })
  registerNavigationRedirects(fixture)
})
