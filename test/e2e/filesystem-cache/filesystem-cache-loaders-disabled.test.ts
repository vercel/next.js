import { registerFilesystemCacheLoaderTests } from '../filesystem-cache-loaders.util'

// TODO(deploy-test-completion): Re-enable this suite in deploy mode.
// It likely mutates files in the isolated local fixture after setup.
// @force-gate !deploy
describe('filesystem-caching with cache disabled', () => {
  registerFilesystemCacheLoaderTests(false)
})
