import { runUseCacheTests } from '../use-cache-test-utils'

process.env.__NEXT_CACHE_COMPONENTS = 'true'
process.env.__NEXT_PARTIAL_PREFETCHING = 'true'

// TODO(deploy-test-completion): Re-enable this suite in deploy mode.
// It likely asserts local CLI or runtime output that deploy tests do not expose.
// @force-gate !deploy
describe('use-cache', () => {
  runUseCacheTests('server-actions-and-fetch-partial')
})
