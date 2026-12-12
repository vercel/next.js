import { runHttpAccessFallbackPrerenderTests } from './http-access-fallback-prerender.util'

// TODO(deploy-test-completion): Re-enable this suite in deploy mode.
// It likely asserts local CLI or runtime output that deploy tests do not expose.
// @force-gate !deploy
describe('Cache Components HTTP Access Fallback Prerender', () => {
  runHttpAccessFallbackPrerenderTests('standard')
})
