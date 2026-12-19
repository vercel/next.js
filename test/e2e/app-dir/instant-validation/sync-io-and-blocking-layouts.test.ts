import { runInstantValidationTests } from './harness.util'
import { registerBlockingLayoutTests } from './sync-io-and-blocking.util'

// The production entry shares one compile for both groups.
// @force-gate dev && !deploy
describe('instant validation', () => {
  runInstantValidationTests(registerBlockingLayoutTests)
})
