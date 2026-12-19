import { runCacheComponentsErrorsTests } from './shared.util'
import { registerErrorAttributionTests } from './error-attribution.util'

// These tests inspect diagnostics from a local production debug build.
// @force-gate start
describe('Cache Components Errors', () => {
  runCacheComponentsErrorsTests(registerErrorAttributionTests, 'debug')
})
