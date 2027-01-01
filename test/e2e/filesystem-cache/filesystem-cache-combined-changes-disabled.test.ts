import {
  CHANGE_NAMES,
  setupFilesystemCacheTest,
} from './filesystem-cache-helpers'

// TODO(deploy-test-completion): Re-enable this suite in deploy mode.
// It likely mutates files in the isolated local fixture after setup.
// @force-gate !deploy
describe('filesystem-caching with cache disabled', () => {
  const { testChangesWhileStopped } = setupFilesystemCacheTest(false)

  // Applies every change at once. The app-changes and config-changes suites
  // also test each change on its own.
  testChangesWhileStopped(CHANGE_NAMES)
})
