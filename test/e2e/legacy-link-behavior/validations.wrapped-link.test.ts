import { setupConsole } from '../legacy-link-console-utils'
import { registerWrappedLinkTests } from '../legacy-link-wrapped-link'

// @force-gate dev && webpack
describe('Validations for <Link legacyBehavior>', () => {
  const { next, newConsoleOutput } = setupConsole(__dirname)
  describe('When rendering from a Server Component', () => {
    registerWrappedLinkTests(next, newConsoleOutput)
  })
})
