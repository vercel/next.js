import { runInstantValidationTests } from './harness.util'
import { registerBlockingAwaitReportingTests } from './head-and-reporting.util'

// @force-gate !deploy
describe('instant validation', () => {
  runInstantValidationTests((ctx) => {
    registerBlockingAwaitReportingTests(ctx)
  })
})
