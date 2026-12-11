import { runTests } from '../dynamic-routing/shared'
import { setupDynamicRoutingMiddleware } from './setup-dynamic-routing-middleware.util'

// Production runs both groups against one build in the original suite.
// @force-gate dev
describe('Dynamic Routing with Middleware', () => {
  runTests(setupDynamicRoutingMiddleware(), 'catch-all-and-assets')
})
