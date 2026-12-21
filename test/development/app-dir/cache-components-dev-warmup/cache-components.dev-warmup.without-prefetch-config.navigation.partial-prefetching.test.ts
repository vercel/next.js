import { runDevWarmupTests } from './dev-warmup.util'

process.env.__NEXT_PARTIAL_PREFETCHING = 'true'

runDevWarmupTests({
  hasRuntimePrefetch: false,
  isInitialLoad: false,
  testGroups: ['cache-reads', 'sync-io'],
})
