process.env.__NEXT_PARTIAL_PREFETCHING = 'true'

import { runInstantValidationTests } from './harness.util'
import { registerAppShellEnsureStaticTests } from './app-shell-ensure-static.util'

// The production entry shares one compile across all ensureStatic groups.
// @force-gate dev && !deploy
describe('instant validation', () => {
  runInstantValidationTests((ctx) => {
    registerAppShellEnsureStaticTests(ctx, 'navigation')
  })
})
