import { join } from 'path'
import { nextTestSetup } from 'e2e-utils'
import { registerLoadingScrollTests } from '../../e2e/app-dir/router-autoscroll-utils'

// @force-gate webpack
describe('router autoscrolling on navigation', () => {
  const { next } = nextTestSetup({
    files: join(__dirname, '../../e2e/app-dir/router-autoscroll'),
  })
  describe('bugs', () => {
    registerLoadingScrollTests(next)
  })
})
