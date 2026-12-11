import { runDevWarmupTests } from './dev-warmup.util'

runDevWarmupTests({
  hasRuntimePrefetch: false,
  isInitialLoad: true,
  testGroups: ['cache-reads', 'private-cache', 'cache-lifetimes', 'sync-io'],
})
