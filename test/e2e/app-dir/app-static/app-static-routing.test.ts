import { registerRoutingTests, setupAppStatic } from '../app-static-test-utils'

// @force-gate !deploy
describe('app-dir static/dynamic handling', () => {
  const context = setupAppStatic([
    'app/blog',
    'app/dynamic-no-gen-params',
    'app/dynamic-no-gen-params-ssr',
    'app/hooks',
    'app/ssr-auto',
    'app/ssr-forced',
  ])
  registerRoutingTests(context)
})
