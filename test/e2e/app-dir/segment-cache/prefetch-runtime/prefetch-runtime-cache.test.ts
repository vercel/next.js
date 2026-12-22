import {
  registerCacheAndErrorTests,
  setupRuntimePrefetch,
} from '../prefetch-runtime-helpers'

// Deploy runs these cases in the original suite.
// @force-gate start
describe('runtime prefetching', () => {
  registerCacheAndErrorTests(setupRuntimePrefetch(__dirname))
})
