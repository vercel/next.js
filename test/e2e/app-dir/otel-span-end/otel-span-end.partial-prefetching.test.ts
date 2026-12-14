import { runOtelSpanEndTests } from '../otel-span-end-tests'

// Deploy runs these variants serially in otel-span-end.test.ts.
// @force-gate !deploy
describe('partialPrefetching: true', () => {
  describe('OpenTelemetry enabled: false', () => {
    runOtelSpanEndTests(__dirname, { partialPrefetching: true, enabled: false })
  })
})
