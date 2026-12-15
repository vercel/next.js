import { runWarmCacheRestarts } from './warm-cache-restarts'

// The persistent dev cache and the HMR protocol under test are Turbopack's.
// @force-gate turbopack
describe('dev restart on a warm Turbopack dev cache', () => {
  runWarmCacheRestarts([1, 2, 3])
})
