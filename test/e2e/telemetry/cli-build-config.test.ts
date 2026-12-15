import path from 'path'
import fs from 'fs-extra'
import { setupCliBuild } from '../telemetry-cli-build-setup'

// These tests inspect local build output. Keep the CLI suite's React 18
// exclusion until the build/server lifecycle race is fixed.
// @force-gate start && !react18
describe('Telemetry CLI', () => {
  const { next } = setupCliBuild()

  describe('production mode', () => {
    jest.setTimeout(180 * 1000)

    it('cli session: package.json custom babel config (plugin)', async () => {
      const babelPkg = JSON.parse(
        await fs.readFile(path.join(__dirname, 'package.babel'), 'utf8')
      )
      const originalPkg = await next.readFile('package.json')
      // Merge the babel field into the existing package.json so we keep
      // `packageManager` and dependencies. Otherwise corepack auto-fetches
      // pnpm and the build fails on CI runners.
      const merged = JSON.stringify({ ...JSON.parse(originalPkg), ...babelPkg })
      await next.patchFile('package.json', merged, async () => {
        const { cliOutput } = await next.build({
          env: {
            NEXT_TELEMETRY_DEBUG: '1',
          },
        })

        const event = /NEXT_CLI_SESSION_STARTED[\s\S]+?{([\s\S]+?)}/
          .exec(cliOutput)
          .pop()

        expect(event).toMatch(/"hasNextConfig": false/)
        expect(event).toMatch(/"buildTarget": "default"/)
        expect(event).toMatch(/"hasWebpackConfig": false/)
        expect(event).toMatch(/"hasBabelConfig": false/)
      })
    })

    it('cli session: custom babel config (preset)', async () => {
      const babelrc = await fs.readFile(
        path.join(__dirname, '.babelrc.preset'),
        'utf8'
      )
      await next.patchFile('.babelrc', babelrc, async () => {
        const { cliOutput } = await next.build({
          env: {
            NEXT_TELEMETRY_DEBUG: '1',
          },
        })

        const event = /NEXT_CLI_SESSION_STARTED[\s\S]+?{([\s\S]+?)}/
          .exec(cliOutput)
          .pop()

        expect(event).toMatch(/"hasNextConfig": false/)
        expect(event).toMatch(/"buildTarget": "default"/)
        expect(event).toMatch(/"hasWebpackConfig": false/)
        expect(event).toMatch(/"hasBabelConfig": false/)
      })
    })
  })
})
