import { registerEnsureStaticNestingTests } from '../ensure-static-config-validation-test-utils'

// Cannot prerender individual pages in deploy mode
// @force-gate !deploy
describe('ensureStatic config validation', () => {
  registerEnsureStaticNestingTests(['shell', 'prefetch'])
})
