import { registerClientHookAbortReasonsTests } from './client-hook-abort-reasons.util'

// This suite covers build diagnostics with --debug-prerender.
// @force-gate start
describe('Cache Components Errors - Client Hook Abort Reasons', () => {
  registerClientHookAbortReasonsTests('debug')
})
