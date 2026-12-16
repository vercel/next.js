import { runInstantValidationTests } from './harness.util'
import { registerSuspenseBoundariesExcludedCacheTests } from './suspense-boundaries.util'

// The production entry shares one compile for all fallback cases.
// @force-gate dev && !deploy
describe('instant validation', () => {
  runInstantValidationTests((ctx) => {
    registerSuspenseBoundariesExcludedCacheTests(ctx)
  })
})
