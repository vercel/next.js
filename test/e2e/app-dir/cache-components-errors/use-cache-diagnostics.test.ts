import { runCacheComponentsErrorsTests } from './shared.util'
import { registerUseCacheTests } from './use-cache.util'
import { registerUseCachePrivateTests } from './use-cache-private.util'

// These tests run local builds to inspect prerender error diagnostics.
// @force-gate !deploy
describe('Cache Components Errors', () => {
  runCacheComponentsErrorsTests((ctx) => {
    registerUseCacheTests(ctx, ['runtime-diagnostics'])
    registerUseCachePrivateTests(ctx)
  }, 'standard')
})
