import { runInstantValidationTests } from './harness.util'
import { registerHeadAndReportingTests } from './head-and-reporting.util'

// @force-gate !deploy
describe('instant validation', () => {
  runInstantValidationTests((ctx) => {
    // Share the compile build across both groups outside dev.
    registerHeadAndReportingTests(ctx, ctx.isNextDev ? 'prefetch' : 'all')
  })
})
