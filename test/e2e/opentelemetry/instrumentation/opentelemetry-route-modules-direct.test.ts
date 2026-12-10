import { registerAppRouteModuleLoading } from '../route-modules-test-utils'

// The custom entrypoint server runs a local production build.
// @force-gate start
describe('opentelemetry App Route module loading - direct entrypoints', () => {
  registerAppRouteModuleLoading(true)
})
