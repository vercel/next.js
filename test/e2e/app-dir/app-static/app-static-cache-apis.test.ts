import { registerCacheApiTests, setupAppStatic } from '../app-static-test-utils'

// @force-gate !deploy
describe('app-dir static/dynamic handling', () => {
  const context = setupAppStatic([
    'app/api/draft-mode',
    'app/api/large-data',
    'app/api/update-tag-error',
    'app/blog',
    'app/dynamic-param-edge',
    'app/force-cache/large-data',
    'app/no-store',
    'app/unstable-cache',
    'app/update-tag-test',
  ])
  registerCacheApiTests(context)
})
