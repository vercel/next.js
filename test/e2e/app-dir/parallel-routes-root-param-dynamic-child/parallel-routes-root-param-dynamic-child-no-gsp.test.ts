import {
  registerWithoutGenerateStaticParams,
  setupDynamicChildTests,
} from './test-utils'

// These cases share the original fixture in build/start and deploy.
// @force-gate dev
describe('parallel-routes-root-param-dynamic-child', () => {
  registerWithoutGenerateStaticParams(setupDynamicChildTests())
})
