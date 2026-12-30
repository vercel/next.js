import { runCacheComponentsErrorsTests } from './shared.util'
import { registerSyncDynamicRequestTests } from './sync-dynamic.util'

// @force-gate dev && webpack
describe('Cache Components Errors', () => {
  runCacheComponentsErrorsTests(registerSyncDynamicRequestTests, 'standard')
})
