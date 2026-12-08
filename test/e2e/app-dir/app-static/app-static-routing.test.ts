import {
  registerRoutingTests,
  registerStreamingTests,
  setupAppStatic,
} from '../app-static-test-utils'

// @force-gate dev
describe('app-dir static/dynamic handling', () => {
  const context = setupAppStatic()
  registerStreamingTests(context)
  registerRoutingTests(context)
})
