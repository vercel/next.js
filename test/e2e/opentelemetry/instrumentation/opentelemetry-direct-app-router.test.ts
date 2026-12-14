import { runOpenTelemetryRequestTests } from '../opentelemetry-request-test-utils'

// The custom entrypoint server runs with built route modules.
// @force-gate start
describe('opentelemetry - direct entrypoints', () => {
  runOpenTelemetryRequestTests({
    router: 'app router',
    useDirectEntrypointHandler: true,
  })
})
