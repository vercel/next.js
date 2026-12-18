process.env.__NEXT_PARTIAL_PREFETCHING = 'true'

import { runInstantValidationTests } from './harness.util'
import { registerAppShellEnsureStaticTests } from './app-shell-ensure-static.util'

// @force-gate !deploy
describe('instant validation', () => {
  runInstantValidationTests((ctx) => {
    registerAppShellEnsureStaticTests(ctx, ctx.isNextDev ? 'cookies' : 'all')
  })
})
