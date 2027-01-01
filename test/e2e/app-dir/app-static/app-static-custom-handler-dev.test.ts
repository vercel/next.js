import {
  setupAppStatic,
  registerDynamicRenderingTests,
  registerFetchPolicyTests,
  registerPagesCacheTests,
} from '../app-static-test-utils'

process.env.CUSTOM_CACHE_HANDLER = '1'

// Other modes share the fixture in app-static-custom-handler.test.ts.
// @force-gate dev && !turbopack
describe('app-dir static/dynamic handling', () => {
  const context = setupAppStatic()
  registerPagesCacheTests(context)
  registerFetchPolicyTests(context)
  registerDynamicRenderingTests(context)
})
