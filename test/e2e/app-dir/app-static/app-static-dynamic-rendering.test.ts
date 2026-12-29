import {
  setupAppStatic,
  registerDynamicRenderingTests,
} from '../app-static-test-utils'

// Other modes share the fixture in app-static.test.ts.
// @force-gate dev && webpack
describe('app-dir static/dynamic handling', () => {
  const context = setupAppStatic()
  registerDynamicRenderingTests(context)
})
