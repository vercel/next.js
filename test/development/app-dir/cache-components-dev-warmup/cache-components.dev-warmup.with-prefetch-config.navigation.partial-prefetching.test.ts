import { runDevWarmupTests } from './dev-warmup.util'

process.env.__NEXT_PARTIAL_PREFETCHING = 'true'

runDevWarmupTests({
  hasRuntimePrefetch: true,
  isInitialLoad: false,
  testGroup: 'cached-data-and-sync-io',
})
