import { runCacheComponentsErrorsTests } from './shared.util'
import { registerSyncDynamicRequestTests } from './sync-dynamic.util'

process.env.__NEXT_PARTIAL_PREFETCHING = 'true'

// @force-gate dev && webpack
describe('Cache Components Errors', () => {
  runCacheComponentsErrorsTests(registerSyncDynamicRequestTests, 'standard')
})
