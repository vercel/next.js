import { runDevWarmupTests } from './dev-warmup.util'

process.env.__NEXT_PARTIAL_PREFETCHING = 'true'

runDevWarmupTests({
  hasRuntimePrefetch: true,
  isInitialLoad: true,
  testGroups: ['request-apis', 'partial-params'],
})
