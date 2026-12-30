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

    it('emits telemetry for usage of `experimental/goRoutes`', async () => {
      await fs.rename(
        path.join(next.testDir, 'next.config.go-routes'),
        path.join(next.testDir, 'next.config.js')
      )

      try {
        const { cliOutput } = await next.build({
          env: { NEXT_TELEMETRY_DEBUG: '1' },
        })

        const events = findAllTelemetryEvents(
          cliOutput,
          'NEXT_BUILD_FEATURE_USAGE'
        )
        expect(events).toContainEqual({
          featureName: 'experimental/goRoutes',
          invocationCount: 1,
        })
      } finally {
        await fs.rename(
          path.join(next.testDir, 'next.config.js'),
          path.join(next.testDir, 'next.config.go-routes')
        )
      }
    })

    it('emits disabled telemetry for `experimental/goRoutes` by default', async () => {
      const { cliOutput } = await next.build({
        env: { NEXT_TELEMETRY_DEBUG: '1' },
      })

      const events = findAllTelemetryEvents(
        cliOutput,
        'NEXT_BUILD_FEATURE_USAGE'
      )
      expect(events).toContainEqual({
        featureName: 'experimental/goRoutes',
        invocationCount: 0,
      })
    })

    it('emits telemetry for filesystem cache in build mode', async () => {
      await fs.rename(
        path.join(next.testDir, 'next.config.filesystem-cache'),
        path.join(next.testDir, 'next.config.js')
      )

      try {
        const { cliOutput } = await next.build({
          env: { NEXT_TELEMETRY_DEBUG: '1' },
        })

        try {
          const featureUsageEvents = findAllTelemetryEvents(
            cliOutput,
            'NEXT_BUILD_FEATURE_USAGE'
          )
          expect(featureUsageEvents).toContainEqual({
            featureName: 'turbopackFileSystemCache',
            invocationCount: 1,
          })
        } catch (err) {
          require('console').error('failing cliOutput', cliOutput, err)
          throw err
        }
      } finally {
        await fs.rename(
          path.join(next.testDir, 'next.config.js'),
          path.join(next.testDir, 'next.config.filesystem-cache')
        )
      }
    })
  })
})
