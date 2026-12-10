import { nextTestSetup } from 'e2e-utils'
import { registerVaryParamsTests } from '../vary-params-base-dynamic-test-utils'

// @force-gate start
describe('segment cache - vary params base dynamic', () => {
  const { next } = nextTestSetup({ files: __dirname })

  registerVaryParamsTests(next, ['browser'])
})
