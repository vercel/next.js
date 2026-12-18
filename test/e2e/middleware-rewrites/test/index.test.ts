import { isNextDev } from 'e2e-utils'
import { registerMiddlewareRewriteTests } from './middleware-rewrite-tests'

function localTest(name: string, run: () => Promise<void>) {
  // @force-gate !deploy
  it(name, run)
}

// TODO(deploy-test-completion): Re-enable this suite in deploy mode.
// FIXME: Fails to deploy
// @force-gate !deploy || !adapter
describe('Middleware Rewrite', () => {
  const splitDevTests = isNextDev && process.env.IS_TURBOPACK_TEST
  registerMiddlewareRewriteTests(splitDevTests ? 'rewrites' : 'all', localTest)
})
