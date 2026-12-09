import { registerRouteModulePreparation } from '../route-modules-test-utils'

// The custom entrypoint server runs a local production build.
// @force-gate start
describe('opentelemetry route module preparation with direct entrypoint handler with parent span', () => {
  registerRouteModulePreparation({
    withParentSpan: true,
    coldTraceparent: false,
  })
})
