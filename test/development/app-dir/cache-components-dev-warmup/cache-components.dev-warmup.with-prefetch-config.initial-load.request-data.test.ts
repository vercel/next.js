import { runDevWarmupTests } from './dev-warmup.util'

runDevWarmupTests({
  hasRuntimePrefetch: true,
  isInitialLoad: true,
  testGroups: ['request-apis', 'partial-params'],
})
