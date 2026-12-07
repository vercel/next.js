import { setupFilesystemCacheTest } from './filesystem-cache-helpers'

// TODO(deploy-test-completion): Re-enable this suite in deploy mode.
// It likely mutates files in the isolated local fixture after setup.
// @force-gate !deploy
describe('filesystem-caching with cache enabled', () => {
  const { testChangesWhileStopped } = setupFilesystemCacheTest(true)

  testChangesWhileStopped(['RSC change'])
  testChangesWhileStopped(['RCC change'])
  testChangesWhileStopped(['Pages change'])
  testChangesWhileStopped(['rename app page'])
})
