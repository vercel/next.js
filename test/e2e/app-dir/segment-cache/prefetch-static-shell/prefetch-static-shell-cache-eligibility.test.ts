import { nextTestSetup } from 'e2e-utils'
import {
  testPrefetchStaticShellCacheEligibility,
  testPrefetchStaticShellEnsureStatic,
} from '../prefetch-static-shell-cache-eligibility-test-utils'

// @force-gate prefetching && !deploy
describe('static App Shell prefetch attempt', () => {
  const { next } = nextTestSetup({ files: __dirname })

  testPrefetchStaticShellCacheEligibility(next)
  testPrefetchStaticShellEnsureStatic(next)
})
