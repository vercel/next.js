import { runOtelSpanEndTests } from '../otel-span-end-tests'

describe('partialPrefetching: true', () => {
  describe('OpenTelemetry enabled: true', () => {
    runOtelSpanEndTests(__dirname, { partialPrefetching: true, enabled: true })
  })
})
