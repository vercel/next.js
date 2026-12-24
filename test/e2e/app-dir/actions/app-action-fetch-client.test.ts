import { setupAppActionTest } from '../app-action-test-setup'
import { registerClientFetchTests } from '../app-action-client-fetch-tests'

// Other modes share the fixture in app-action-fetch.test.ts.
// @force-gate dev && webpack
describe('app-dir action handling', () => {
  const context = setupAppActionTest()
  describe('fetch actions', () => {
    registerClientFetchTests(context)
  })
})
