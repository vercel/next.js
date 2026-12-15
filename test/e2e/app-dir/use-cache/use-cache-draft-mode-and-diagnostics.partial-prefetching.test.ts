import { runUseCacheTests } from '../use-cache-test-utils'

process.env.__NEXT_CACHE_COMPONENTS = 'true'
process.env.__NEXT_CACHE_COMPONENTS = 'true'
process.env.__NEXT_PARTIAL_PREFETCHING = 'true'

// @force-gate dev && webpack
describe('use-cache', () => {
  runUseCacheTests('draft-mode-and-diagnostics')
})
