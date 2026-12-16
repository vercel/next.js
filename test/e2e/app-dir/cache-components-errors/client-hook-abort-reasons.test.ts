import { registerClientHookAbortReasonsTests } from './client-hook-abort-reasons.util'

// TODO(deploy-test-completion): Re-enable this suite in deploy mode.
// It likely asserts local CLI or runtime output that deploy tests do not expose.
// @force-gate !deploy
describe('Cache Components Errors - Client Hook Abort Reasons', () => {
  registerClientHookAbortReasonsTests('standard')
})
