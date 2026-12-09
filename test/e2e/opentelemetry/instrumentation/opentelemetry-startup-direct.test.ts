import { runInstrumentationStartupTest } from '../startup-test-utils'

// The custom entrypoint server runs with built route modules.
// @force-gate start
describe('opentelemetry instrumentation startup - direct entrypoints', () => {
  runInstrumentationStartupTest({ useDirectEntrypointHandler: true })
})
