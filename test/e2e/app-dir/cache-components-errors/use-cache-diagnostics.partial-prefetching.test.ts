import { runCacheComponentsErrorsTests } from './shared.util'
import { registerUseCacheTests } from './use-cache.util'
import { registerUseCachePrivateTests } from './use-cache-private.util'

process.env.__NEXT_PARTIAL_PREFETCHING = 'true'

// These tests run local builds to inspect prerender error diagnostics.
// @force-gate !deploy
describe('Cache Components Errors', () => {
  runCacheComponentsErrorsTests((ctx) => {
    registerUseCacheTests(ctx, ['runtime-diagnostics', 'ignore-listed'])
    registerUseCachePrivateTests(ctx)
  }, 'standard')
})
