import { runCacheComponentsErrorsTests } from './shared.util'
import { registerUseCacheTests } from './use-cache.util'

process.env.__NEXT_PARTIAL_PREFETCHING = 'true'

// This suite covers build diagnostics with --debug-prerender.
// @force-gate start
describe('Cache Components Errors', () => {
  runCacheComponentsErrorsTests((ctx) => {
    registerUseCacheTests(ctx, ['request-apis', 'cache-lifetimes'])
  }, 'debug')
})
