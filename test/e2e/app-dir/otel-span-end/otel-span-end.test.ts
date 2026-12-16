import { isNextDeploy } from 'e2e-utils'
import { runOtelSpanEndTests } from '../otel-span-end-tests'

// Keep deploy variants serial because they revalidate the same project-wide tag.
const variants = isNextDeploy ? [false, true] : [false]

describe.each(variants)('partialPrefetching: %s', (partialPrefetching) => {
  describe.each(variants)('OpenTelemetry enabled: %s', (enabled) => {
    runOtelSpanEndTests(__dirname, { partialPrefetching, enabled })
  })
})
