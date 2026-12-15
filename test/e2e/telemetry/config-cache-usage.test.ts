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
