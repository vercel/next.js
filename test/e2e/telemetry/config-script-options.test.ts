import fs from 'fs-extra'
import path from 'path'
import { nextTestSetup } from 'e2e-utils'
import { findAllTelemetryEvents } from 'next-test-utils'

describe('config telemetry', () => {
  // These tests invoke local builds to inspect their telemetry output.
  // @force-gate start
  describe('production mode', () => {
    const { next } = nextTestSetup({
      files: __dirname,
      skipStart: true,
    })

    // `experimental.optimizeCss` is a webpack-only feature that relies on
    // `critters`; Turbopack does not emit this feature usage event.
    // @force-gate !turbopack
    it('emits telemetry for usage of `optimizeCss`', async () => {
      await fs.rename(
        path.join(next.testDir, 'next.config.optimize-css'),
        path.join(next.testDir, 'next.config.js')
      )

      const { cliOutput } = await next.build({
        env: { NEXT_TELEMETRY_DEBUG: '1' },
      })

      await fs.rename(
        path.join(next.testDir, 'next.config.js'),
        path.join(next.testDir, 'next.config.optimize-css')
      )

      const events = findAllTelemetryEvents(
        cliOutput,
        'NEXT_BUILD_FEATURE_USAGE'
      )
      expect(events).toContainEqual({
        featureName: 'experimental/optimizeCss',
        invocationCount: 1,
      })
    })

    it('emits telemetry for usage of `nextScriptWorkers`', async () => {
      await fs.rename(
        path.join(next.testDir, 'next.config.next-script-workers'),
        path.join(next.testDir, 'next.config.js')
      )

      const { cliOutput } = await next.build({
        env: { NEXT_TELEMETRY_DEBUG: '1' },
      })

      await fs.rename(
        path.join(next.testDir, 'next.config.js'),
        path.join(next.testDir, 'next.config.next-script-workers')
      )

      const featureUsageEvents = findAllTelemetryEvents(
        cliOutput,
        'NEXT_BUILD_FEATURE_USAGE'
      )
      expect(featureUsageEvents).toContainEqual({
        featureName: 'experimental/nextScriptWorkers',
        invocationCount: 1,
      })
    })
  })
})
