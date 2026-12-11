import { registerNextAfterRequestContextTests } from '../next-after-app-test-utils'

// This suite patches fixture files and reads process-local runtime logs, which
// are unavailable after deployment.
// @force-gate !deploy
describe('after() in nodejs runtime', () => {
  registerNextAfterRequestContextTests('nodejs', 'route-handler')
})
