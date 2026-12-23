import { runInstantValidationTests } from './harness.util'
import { registerSuspenseBoundariesUrlDataTests } from './suspense-boundaries.util'

// @force-gate !deploy
describe('instant validation', () => {
  runInstantValidationTests((ctx) => {
    registerSuspenseBoundariesUrlDataTests(ctx)
  })
})
