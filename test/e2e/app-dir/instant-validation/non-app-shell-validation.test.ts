import { runInstantValidationTests } from './harness.util'
import { registerNonAppShellValidationTests } from './head-and-reporting.util'

// This group covers validation behavior when Partial Prefetching is disabled.
// @force-gate !deploy
// @force-gate !partialPrefetchingGlobal
describe('instant validation', () => {
  runInstantValidationTests((ctx) => {
    registerNonAppShellValidationTests(ctx, ctx.isNextDev ? 'routes' : 'all')
  })
})
