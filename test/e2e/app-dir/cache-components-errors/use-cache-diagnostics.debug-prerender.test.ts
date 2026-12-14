import { runCacheComponentsErrorsTests } from './shared.util'
import { registerUseCacheTests } from './use-cache.util'
import { registerUseCachePrivateTests } from './use-cache-private.util'

// This suite covers build diagnostics with --debug-prerender.
// @force-gate start
describe('Cache Components Errors', () => {
  runCacheComponentsErrorsTests((ctx) => {
    registerUseCacheTests(ctx, ['runtime-diagnostics'])
    registerUseCachePrivateTests(ctx)
  }, 'debug')
})
