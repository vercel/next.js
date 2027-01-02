import { runUseCacheTests } from '../use-cache-test-utils'

// TODO(deploy-test-completion): Re-enable this suite in deploy mode.
// It likely asserts local CLI or runtime output that deploy tests do not expose.
// @force-gate !deploy
describe('use-cache', () => {
  runUseCacheTests('metadata-and-deduplication')
})
