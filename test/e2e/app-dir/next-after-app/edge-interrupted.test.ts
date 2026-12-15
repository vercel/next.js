import {
  registerInterruptedRenderTests,
  setupNextAfterTests,
} from '../next-after-app-test-utils'

// Other modes share the fixture in edge.test.ts.
// @force-gate dev && webpack
describe('after() in edge runtime', () => {
  registerInterruptedRenderTests(setupNextAfterTests('edge'))
})
