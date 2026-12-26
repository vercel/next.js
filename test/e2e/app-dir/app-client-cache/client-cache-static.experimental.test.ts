import { registerStaticStaleTimeTests } from './client-cache-experimental-static'

// Deploy runs these cases in the original suite.
// @force-gate !deploy
describe('app dir client cache semantics (experimental staleTimes)', () => {
  registerStaticStaleTimeTests()
})
