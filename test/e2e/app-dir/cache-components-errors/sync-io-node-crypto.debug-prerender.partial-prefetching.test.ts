import { runCacheComponentsErrorsTests } from './shared.util'
import { registerSyncIoNodeCryptoTests } from './sync-io-node-crypto.util'

process.env.__NEXT_PARTIAL_PREFETCHING = 'true'

// These tests inspect diagnostics from a local production debug build.
// @force-gate start
describe('Cache Components Errors', () => {
  runCacheComponentsErrorsTests(registerSyncIoNodeCryptoTests, 'debug')
})
