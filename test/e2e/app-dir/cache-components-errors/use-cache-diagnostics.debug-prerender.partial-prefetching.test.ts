import { runCacheComponentsErrorsTests } from './shared.util'
import { registerUseCacheTests } from './use-cache.util'
import { registerUseCachePrivateTests } from './use-cache-private.util'

process.env.__NEXT_PARTIAL_PREFETCHING = 'true'

// This suite covers build diagnostics with --debug-prerender.
// @force-gate start
describe('Cache Components Errors', () => {
  runCacheComponentsErrorsTests((ctx) => {
    registerUseCacheTests(ctx, ['runtime-diagnostics', 'ignore-listed'])
    registerUseCachePrivateTests(ctx)
  }, 'debug')
})
