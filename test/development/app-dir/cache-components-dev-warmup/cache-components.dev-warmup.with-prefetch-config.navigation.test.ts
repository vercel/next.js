import { runDevWarmupTests } from './dev-warmup.util'

runDevWarmupTests({
  hasRuntimePrefetch: true,
  isInitialLoad: false,
  testGroup: 'cached-data-and-sync-io',
})
