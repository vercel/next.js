import { runDevWarmupTests } from './dev-warmup.util'

runDevWarmupTests({
  hasRuntimePrefetch: false,
  isInitialLoad: true,
  testGroup: 'request-data',
})
