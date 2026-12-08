import { runInstantValidationTests } from './harness.util'
import {
  registerSuspenseBoundariesExcludedCacheTests,
  registerSuspenseBoundariesFallbackTests,
  registerSuspenseBoundariesLoadingTests,
} from './suspense-boundaries.util'

// @force-gate !deploy
describe('instant validation', () => {
  runInstantValidationTests((ctx) => {
    registerSuspenseBoundariesFallbackTests(ctx)
    if (!ctx.isNextDev) {
      registerSuspenseBoundariesExcludedCacheTests(ctx)
      registerSuspenseBoundariesLoadingTests(ctx)
    }
  })
})
