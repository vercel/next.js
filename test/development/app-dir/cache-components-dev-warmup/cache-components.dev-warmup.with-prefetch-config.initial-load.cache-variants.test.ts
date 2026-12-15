import { runDevWarmupTests } from './dev-warmup.util'

runDevWarmupTests({
  hasRuntimePrefetch: true,
  isInitialLoad: true,
  testGroups: ['private-cache', 'cache-lifetimes'],
})
