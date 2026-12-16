import { setupAppActionTest } from '../../../e2e/app-dir/app-action-test-setup'
import {
  registerInvalidActionTests,
  registerNonActionFormTest,
  registerActionErrorRecoveryTests,
} from '../../../e2e/app-dir/app-action-error-tests'

describe('app-dir action handling', () => {
  const setup = setupAppActionTest()
  registerInvalidActionTests(setup)
  registerNonActionFormTest(setup)
  registerActionErrorRecoveryTests(setup)
})
