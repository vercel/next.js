import {
  registerStreamingTests,
  setupAppStatic,
} from '../app-static-test-utils'

// @force-gate !deploy
describe('app-dir static/dynamic handling', () => {
  const context = setupAppStatic([
    'app/articles',
    'app/stale-cache-serving',
    'app/stale-cache-serving-edge',
  ])
  registerStreamingTests(context)
})
