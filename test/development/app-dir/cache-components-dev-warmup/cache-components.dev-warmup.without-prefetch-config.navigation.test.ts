import { runDevWarmupTests } from './dev-warmup.util'

runDevWarmupTests({
  hasRuntimePrefetch: false,
  isInitialLoad: false,
  testGroups: ['cache-reads', 'sync-io'],
})
