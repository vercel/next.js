import { nextTestSetup } from 'e2e-utils'
import { findAllTelemetryEvents } from 'next-test-utils'

describe('config telemetry', () => {
  // These tests invoke local builds to inspect their telemetry output.
  // @force-gate start
  describe('production mode', () => {
    const { next, isTurbopack } = nextTestSetup({
      files: __dirname,
      skipStart: true,
    })

    it('emits telemery for usage of image, script & dynamic', async () => {
      const { cliOutput } = await next.build({
        env: { NEXT_TELEMETRY_DEBUG: '1' },
      })
      const featureUsageEvents = findAllTelemetryEvents(
        cliOutput,
        'NEXT_BUILD_FEATURE_USAGE'
      )

      expect(featureUsageEvents).toEqual(
        expect.arrayContaining([
          {
            featureName: 'next/image',
            // FIXME: Webpack is missing a reference, Should be +1 from App Router
            invocationCount: isTurbopack ? 3 : 2,
          },
          {
            featureName: 'next/script',
            invocationCount: 1,
          },
          {
            featureName: 'next/dynamic',
            invocationCount: 1,
          },
        ])
      )
    })

    // Turbopack intentionally does not support these events
    // @force-gate !turbopack
    it('emits telemetry for usage of next/legacy/image', async () => {
      const { cliOutput } = await next.build({
        env: { NEXT_TELEMETRY_DEBUG: '1' },
      })
      const featureUsageEvents = findAllTelemetryEvents(
        cliOutput,
        'NEXT_BUILD_FEATURE_USAGE'
      )
      expect(featureUsageEvents).toContainEqual({
        featureName: 'next/legacy/image',
        invocationCount: 2,
      })
      expect(featureUsageEvents).toContainEqual({
        featureName: 'next/image',
        invocationCount: 2,
      })
    })

    // Turbopack intentionally does not support these events
    // @force-gate !turbopack
    it('emits telemetry for usage of @vercel/og', async () => {
      const { cliOutput } = await next.build({
        env: { NEXT_TELEMETRY_DEBUG: '1' },
      })
      const featureUsageEvents = findAllTelemetryEvents(
        cliOutput,
        'NEXT_BUILD_FEATURE_USAGE'
      )
      expect(featureUsageEvents).toContainEqual({
        featureName: 'vercelImageGeneration',
        invocationCount: 1,
      })
    })
  })
})
