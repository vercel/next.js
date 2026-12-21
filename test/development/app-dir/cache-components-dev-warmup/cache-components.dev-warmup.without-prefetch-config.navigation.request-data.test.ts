import { runDevWarmupTests } from './dev-warmup.util'

runDevWarmupTests({
  hasRuntimePrefetch: false,
  isInitialLoad: false,
  testGroups: ['request-apis', 'partial-params'],
})
