import { runOtelSpanEndTests } from '../otel-span-end-tests'

describe('partialPrefetching: true', () => {
  describe('OpenTelemetry enabled: false', () => {
    runOtelSpanEndTests(__dirname, { partialPrefetching: true, enabled: false })
  })
})
