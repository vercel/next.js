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

    it('emits telemetry for usage of middleware', async () => {
      await fs.writeFile(
        path.join(next.testDir, 'middleware.js'),
        `export function middleware () { }`
      )

      const { cliOutput } = await next.build({
        env: { NEXT_TELEMETRY_DEBUG: '1' },
      })

      await fs.remove(path.join(next.testDir, 'middleware.js'))

      const buildOptimizedEvents = findAllTelemetryEvents(
        cliOutput,
        'NEXT_BUILD_OPTIMIZED'
      )
      expect(buildOptimizedEvents).toContainEqual(
        expect.objectContaining({
          middlewareCount: 1,
        })
      )
    })

    // Turbopack intentionally does not support these events
    // @force-gate !turbopack
    it('emits telemetry for transpilePackages', async () => {
      await fs.rename(
        path.join(next.testDir, 'next.config.transpile-packages'),
        path.join(next.testDir, 'next.config.js')
      )

      const { cliOutput } = await next.build({
        env: { NEXT_TELEMETRY_DEBUG: '1' },
      })

      await fs.rename(
        path.join(next.testDir, 'next.config.js'),
        path.join(next.testDir, 'next.config.transpile-packages')
      )

      const featureUsageEvents = findAllTelemetryEvents(
        cliOutput,
        'NEXT_BUILD_FEATURE_USAGE'
      )
      expect(featureUsageEvents).toContainEqual({
        featureName: 'transpilePackages',
        invocationCount: 1,
      })
    })

    // Turbopack intentionally does not support these events
    // @force-gate !turbopack
    it('emits telemetry for middleware related options', async () => {
      await fs.rename(
        path.join(next.testDir, 'next.config.middleware-options'),
        path.join(next.testDir, 'next.config.js')
      )

      const { cliOutput } = await next.build({
        env: { NEXT_TELEMETRY_DEBUG: '1' },
      })

      await fs.rename(
        path.join(next.testDir, 'next.config.js'),
        path.join(next.testDir, 'next.config.middleware-options')
      )

      const featureUsageEvents = findAllTelemetryEvents(
        cliOutput,
        'NEXT_BUILD_FEATURE_USAGE'
      )
      expect(featureUsageEvents).toContainEqual({
        featureName: 'skipProxyUrlNormalize',
        invocationCount: 1,
      })
      expect(featureUsageEvents).toContainEqual({
        featureName: 'skipTrailingSlashRedirect',
        invocationCount: 1,
      })
    })
  })
})
