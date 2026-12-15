import { setupConsole } from './console-utils'
import { registerWrappedLinkTests } from './wrapped-link'

// @force-gate dev && webpack
describe('Validations for <Link legacyBehavior>', () => {
  const { next, newConsoleOutput } = setupConsole()
  describe('When rendering from a Server Component', () => {
    registerWrappedLinkTests(next, newConsoleOutput)
  })
})
