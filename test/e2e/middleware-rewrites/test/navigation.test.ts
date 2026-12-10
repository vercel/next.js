import { registerMiddlewareRewriteTests } from './middleware-rewrite-tests'

function localTest(name: string, run: () => Promise<void>) {
  // @force-gate !deploy
  it(name, run)
}

// The other modes run both groups in a single fixture.
// @force-gate dev && turbopack
describe('Middleware Rewrite', () => {
  registerMiddlewareRewriteTests('navigation', localTest)
})
