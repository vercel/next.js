import { runOtelSpanEndTests } from '../otel-span-end-tests'

// Deploy runs these variants serially in otel-span-end.test.ts.
// @force-gate !deploy
describe('partialPrefetching: false', () => {
  describe('OpenTelemetry enabled: true', () => {
    runOtelSpanEndTests(__dirname, { partialPrefetching: false, enabled: true })
  })
})
