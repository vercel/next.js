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

    it('cli session: babel tooling config', async () => {
      // Read the fixture content from the source dir rather than from
      // `next.testDir`, since the isolated install may not reliably copy
      // top-level dotfiles. `patchFile` writes the file, runs the callback,
      // and restores/removes it afterwards regardless of build outcome.
      const babelrc = await fs.readFile(
        path.join(__dirname, '.babelrc.default'),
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

    it('cli session: custom babel config (plugin)', async () => {
      const babelrc = await fs.readFile(
        path.join(__dirname, '.babelrc.plugin'),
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
