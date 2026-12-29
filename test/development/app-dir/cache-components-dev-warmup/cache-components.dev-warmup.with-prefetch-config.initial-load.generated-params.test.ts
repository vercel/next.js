import { runDevWarmupTests } from './dev-warmup.util'

runDevWarmupTests({
  hasRuntimePrefetch: true,
  isInitialLoad: true,
  testGroups: ['generated-params'],
})
