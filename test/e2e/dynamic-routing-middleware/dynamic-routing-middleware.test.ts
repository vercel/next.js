import { runTests } from '../dynamic-routing/shared'
import { setupDynamicRoutingMiddleware } from './setup-dynamic-routing-middleware.util'

// TODO(deploy-test-completion): Re-enable this suite in deploy mode.
// It likely mutates files in the isolated local fixture after setup.
// @force-gate !deploy
describe('Dynamic Routing with Middleware', () => {
  const context = setupDynamicRoutingMiddleware()
  runTests(context, context.isNextDev ? 'navigation' : undefined)
})
