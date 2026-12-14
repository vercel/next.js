process.env.__NEXT_PARTIAL_PREFETCHING = 'true'

import { registerAppShellExcludedCacheTests } from '../instant-validation-app-shell-excluded-caches-test-utils'
import { runInstantValidationTests } from './harness.util'

// @force-gate !deploy
describe('instant validation', () => {
  runInstantValidationTests((ctx) => {
    registerAppShellExcludedCacheTests(
      ctx,
      ctx.isNextDev ? 'invalid-short-stale-time' : 'all'
    )
  })
})
