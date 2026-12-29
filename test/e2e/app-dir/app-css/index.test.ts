import { registerAppCssTests } from '../app-css-test-suite'

// TODO(deploy-test-completion): Re-enable this suite in deploy mode.
// It likely mutates files in the isolated local fixture after setup.
// @force-gate !deploy
describe('app dir - css', () => {
  registerAppCssTests()
})
