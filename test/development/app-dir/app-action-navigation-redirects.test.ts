import { registerAppActionNavigationRedirects } from '../../e2e/app-dir/app-action-navigation-redirects.util'
import { setupAppActionTest } from '../../e2e/app-dir/app-action-test-setup'

describe('app-dir action handling', () => {
  const { next, isNextDeploy } = setupAppActionTest()
  registerAppActionNavigationRedirects(next, isNextDeploy)
})
