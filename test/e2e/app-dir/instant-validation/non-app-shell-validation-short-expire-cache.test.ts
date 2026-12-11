import { runInstantValidationTests } from './harness.util'
import { registerNonAppShellValidationTests } from './head-and-reporting.util'

// The production entry shares one compile across the non-app shell cases.
// @force-gate dev && !deploy
// @force-gate !partialPrefetchingGlobal
describe('instant validation', () => {
  runInstantValidationTests((ctx) => {
    registerNonAppShellValidationTests(ctx, 'short-expire-cache')
  })
})
