import { runInstantValidationTests } from './harness.util'
import { registerValidationOptOutTests } from './head-and-reporting.util'

// @force-gate !deploy
describe('instant validation', () => {
  runInstantValidationTests((ctx) => {
    registerValidationOptOutTests(ctx)
  })
})
