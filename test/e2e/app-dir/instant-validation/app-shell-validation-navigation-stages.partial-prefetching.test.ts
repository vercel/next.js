process.env.__NEXT_PARTIAL_PREFETCHING = 'true'

import { runInstantValidationTests } from './harness.util'
import { registerAppShellValidationTests } from './app-shell-validation.util'

// The production entry shares one compile across all app shell cases.
// @force-gate dev && !deploy
describe('instant validation', () => {
  runInstantValidationTests((ctx) => {
    registerAppShellValidationTests(ctx, 'navigation-stages')
  })
})
