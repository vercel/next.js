import { runInstantValidationTests } from './harness.util'
import { registerRouteGroupTests } from './slots-and-groups.util'

// The production entry shares one compile for all slot and group cases.
// @force-gate dev && !deploy
describe('instant validation', () => {
  runInstantValidationTests(registerRouteGroupTests)
})
