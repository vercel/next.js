import {
  registerFetchCacheTests,
  setupAppStatic,
} from '../app-static-test-utils'

// @force-gate !deploy
describe('app-dir static/dynamic handling', () => {
  const context = setupAppStatic([
    'app/variable-revalidate',
    'app/variable-revalidate-edge',
    'lib',
  ])
  registerFetchCacheTests(context)
})
