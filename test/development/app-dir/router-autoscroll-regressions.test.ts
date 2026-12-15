import { join } from 'path'
import { nextTestSetup } from 'e2e-utils'
import { registerScrollRegressions } from '../../e2e/app-dir/router-autoscroll-utils'

describe('router autoscrolling on navigation', () => {
  const { next } = nextTestSetup({
    files: join(__dirname, '../../e2e/app-dir/router-autoscroll'),
  })
  registerScrollRegressions(next)
})
