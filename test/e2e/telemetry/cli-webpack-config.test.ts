import path from 'path'
import fs from 'fs-extra'
import { setupCliBuild } from '../telemetry-cli-build-setup'
import { findAllTelemetryEvents } from 'next-test-utils'

// These tests inspect local build output. Keep the CLI suite's React 18
// exclusion until the build/server lifecycle race is fixed.
// @force-gate start && !react18
describe('Telemetry CLI', () => {
  const { next, isTurbopack } = setupCliBuild()

  describe('production mode', () => {
    jest.setTimeout(180 * 1000)

    it('cli session: next config with webpack', async () => {
      const nextConfig = await fs.readFile(
        path.join(__dirname, 'next.config.webpack'),
        'utf8'
      )
      await next.patchFile('next.config.js', nextConfig, async () => {
        const { cliOutput } = await next.build({
          env: {
            NEXT_TELEMETRY_DEBUG: '1',
          },
        })

        const event = /NEXT_CLI_SESSION_STARTED[\s\S]+?{([\s\S]+?)}/
          .exec(cliOutput)
          .pop()

        expect(event).toMatch(/"hasNextConfig": true/)
        expect(event).toMatch(/"buildTarget": "default"/)
        expect(event).toMatch(/"hasWebpackConfig": true/)
        expect(event).toMatch(/"hasBabelConfig": false/)

        if (!isTurbopack) {
          const featureUsageEvents = findAllTelemetryEvents(
            cliOutput,
            'NEXT_BUILD_FEATURE_USAGE'
          )
          expect(featureUsageEvents).toContainEqual({
            featureName: 'swcStyledComponents',
            invocationCount: 0,
          })

          expect(featureUsageEvents).toContainEqual({
            featureName: 'webpackPlugins',
            invocationCount: 1,
          })
        }
      })
    })
  })
})
