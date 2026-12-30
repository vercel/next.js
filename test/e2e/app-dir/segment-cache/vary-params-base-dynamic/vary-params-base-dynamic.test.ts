import { nextTestSetup } from 'e2e-utils'
import { registerVaryParamsTests } from '../vary-params-base-dynamic-test-utils'

describe('segment cache - vary params base dynamic', () => {
  const { next, isNextDev, isNextDeploy } = nextTestSetup({
    files: __dirname,
  })

  if (isNextDev) {
    test('prefetching is disabled in dev mode', () => {})
    return
  }

  // Keep the cases in one deployment because they invalidate the same paths
  // and cache tags. Local production instances have separate caches.
  registerVaryParamsTests(
    next,
    isNextDeploy
      ? ['time-based', 'api', 'browser', 'production-shape']
      : ['time-based', 'production-shape']
  )
})
