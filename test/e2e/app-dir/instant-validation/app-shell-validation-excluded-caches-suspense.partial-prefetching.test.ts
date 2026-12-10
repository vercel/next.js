process.env.__NEXT_PARTIAL_PREFETCHING = 'true'

import { registerAppShellExcludedCacheTests } from '../instant-validation-app-shell-excluded-caches-test-utils'
import { runInstantValidationTests } from './harness.util'

// The production entry shares one compile across all three cache groups.
// @force-gate dev && !deploy
describe('instant validation', () => {
  runInstantValidationTests((ctx) => {
    registerAppShellExcludedCacheTests(ctx, 'short-stale-time-with-suspense')
  })
})
