import { runCacheComponentsErrorsTests } from './shared.util'
import { registerUseCacheTests } from './use-cache.util'

// This suite covers build diagnostics with --debug-prerender.
// @force-gate start
describe('Cache Components Errors', () => {
  runCacheComponentsErrorsTests((ctx) => {
    registerUseCacheTests(ctx, ['request-apis', 'ignore-listed'])
  }, 'debug')
})
