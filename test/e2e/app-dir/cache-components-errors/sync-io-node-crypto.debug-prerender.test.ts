import { runCacheComponentsErrorsTests } from './shared.util'
import { registerSyncIoNodeCryptoTests } from './sync-io-node-crypto.util'

// These tests inspect diagnostics from a local production debug build.
// @force-gate start
describe('Cache Components Errors', () => {
  runCacheComponentsErrorsTests(registerSyncIoNodeCryptoTests, 'debug')
})
