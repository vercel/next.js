import { nextTestSetup } from 'e2e-utils'
import { testPrefetchStaticShellRequests } from '../prefetch-static-shell-requests-test-utils'

// @force-gate prefetching && !deploy
describe('static App Shell prefetch attempt', () => {
  const { next } = nextTestSetup({ files: __dirname })

  testPrefetchStaticShellRequests(next)
})
