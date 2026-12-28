import { setupAppActionTest } from '../app-action-test-setup'
import { registerActionModuleTests } from '../app-action-module-tests'

// @force-gate dev && webpack
describe('app-dir action handling', () => {
  registerActionModuleTests(setupAppActionTest())
})
