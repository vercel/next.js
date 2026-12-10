import { nextTestSetup, isNextDev } from 'e2e-utils'
import { runTests } from './shared'

// Production uses the original fixture for all cases so it builds once.
// @force-gate dev
describe('Dynamic Routing', () => {
  const { next, isTurbopack } = nextTestSetup({
    files: __dirname,
    disableAutoSkewProtection: true,
  })

  runTests(
    { next, isNextDev, isTurbopack, middlewareEnabled: false },
    'catch-all-and-assets'
  )
})
