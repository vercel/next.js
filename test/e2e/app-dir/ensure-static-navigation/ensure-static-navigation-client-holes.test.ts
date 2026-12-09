import { registerEnsureStaticNavigationTests } from '../ensure-static-navigation-test-utils'

// We skip webpack because the stack traces vary across bundlers.
// We skip deploy, because build-time tests rely on CLI output and
// manually prerendering pages, which is not supported in deploy mode.
// @force-gate turbopack && !deploy
describe('ensureStatic = "navigation"', () => {
  registerEnsureStaticNavigationTests(__dirname, 'client-holes')
})
