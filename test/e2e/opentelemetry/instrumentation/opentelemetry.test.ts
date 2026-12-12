import { runOpenTelemetryRequestTests } from '../opentelemetry-request-test-utils'

describe('opentelemetry - default', () => {
  runOpenTelemetryRequestTests({ router: 'app router' })
})
