import { runInstantValidationTests } from './harness.util'
import { registerSuspenseBoundariesFallbackTests } from './suspense-boundaries.util'

// @force-gate !deploy
describe('instant validation', () => {
  runInstantValidationTests((ctx) => {
    registerSuspenseBoundariesFallbackTests(ctx)
  })
})
