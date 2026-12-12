import { runDevWarmupTests } from './dev-warmup.util'

runDevWarmupTests({
  hasRuntimePrefetch: true,
  isInitialLoad: false,
  testGroups: ['cache-reads', 'sync-io'],
})
