import { registerRouteModulePreparation } from '../route-modules-test-utils'

// The custom entrypoint server runs a local production build.
// @force-gate start
describe('opentelemetry route module preparation with direct entrypoint handler without parent span, cold request with traceparent', () => {
  registerRouteModulePreparation({
    withParentSpan: false,
    coldTraceparent: true,
  })
})
