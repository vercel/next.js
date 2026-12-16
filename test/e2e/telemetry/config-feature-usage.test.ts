import fs from 'fs-extra'
import path from 'path'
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

    it('emits telemetry for usage of `experimental/cacheComponents`', async () => {
      await fs.rename(
        path.join(next.testDir, 'next.config.cache-components'),
        path.join(next.testDir, 'next.config.js')
      )

      const { cliOutput } = await next.build({
        env: { NEXT_TELEMETRY_DEBUG: '1' },
      })

      await fs.rename(
        path.join(next.testDir, 'next.config.js'),
        path.join(next.testDir, 'next.config.cache-components')
      )

      const events = findAllTelemetryEvents(
        cliOutput,
        'NEXT_BUILD_FEATURE_USAGE'
      )
      expect(events).toContainEqual({
        featureName: 'experimental/cacheComponents',
        invocationCount: 1,
      })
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

    // TODO: support use cache tracking in Turbopack
    // @gate !turbopack
    it('emits telemetry for useCache directive', async () => {
      // use cache depends on cacheComponents flag
      await fs.rename(
        path.join(next.testDir, 'next.config.use-cache'),
        path.join(next.testDir, 'next.config.js')
      )

      await fs.move(
        path.join(next.testDir, 'app'),
        path.join(next.testDir, '~app')
      )
      await fs.move(
        path.join(next.testDir, '_app'),
        path.join(next.testDir, 'app')
      )

      const { cliOutput } = await next.build({
        env: { NEXT_TELEMETRY_DEBUG: '1' },
      })

      await fs.rename(
        path.join(next.testDir, 'next.config.js'),
        path.join(next.testDir, 'next.config.use-cache')
      )

      await fs.move(
        path.join(next.testDir, 'app'),
        path.join(next.testDir, '_app')
      )
      await fs.move(
        path.join(next.testDir, '~app'),
        path.join(next.testDir, 'app')
      )

      const featureUsageEvents = findAllTelemetryEvents(
        cliOutput,
        'NEXT_BUILD_FEATURE_USAGE'
      )

      expect(featureUsageEvents).toContainEqual({
        featureName: 'useCache/default',
        invocationCount: 2,
      })

      expect(featureUsageEvents).toContainEqual({
        featureName: 'useCache/custom',
        invocationCount: 3,
      })
    })
  })
})
