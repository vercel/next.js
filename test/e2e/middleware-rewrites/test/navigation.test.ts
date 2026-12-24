import { registerMiddlewareRewriteTests } from './middleware-rewrite-tests'

function localTest(name: string, run: () => Promise<void>) {
  // @force-gate !deploy
  it(name, run)
}

// Production and deploy run both groups in a single fixture.
// @force-gate dev
describe('Middleware Rewrite', () => {
  registerMiddlewareRewriteTests('navigation', localTest)
})
