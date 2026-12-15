import { runOtelSpanEndTests } from '../otel-span-end-tests'

describe('partialPrefetching: false', () => {
  describe('OpenTelemetry enabled: true', () => {
    runOtelSpanEndTests(__dirname, { partialPrefetching: false, enabled: true })
  })
})
