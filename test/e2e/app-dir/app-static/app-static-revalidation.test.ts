import {
  setupAppStatic,
  registerTagRevalidationTests,
  registerConfigRevalidationTests,
} from '../app-static-test-utils'

// Other modes share the fixture in app-static.test.ts.
// @force-gate dev && webpack
describe('app-dir static/dynamic handling', () => {
  const context = setupAppStatic()
  registerTagRevalidationTests(context)
  registerConfigRevalidationTests(context)
})
