import { runOtelSpanEndTests } from '../otel-span-end-tests'

describe('partialPrefetching: false', () => {
  describe('OpenTelemetry enabled: false', () => {
    runOtelSpanEndTests(__dirname, {
      partialPrefetching: false,
      enabled: false,
    })
  })
})
