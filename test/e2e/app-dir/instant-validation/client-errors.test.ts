import { runInstantValidationTests } from './harness.util'
import { registerClientErrorTests } from './client.util'

// The production entry shares one compile with the client component cases.
// @force-gate dev && !deploy
describe('instant validation', () => {
  runInstantValidationTests(registerClientErrorTests)
})
