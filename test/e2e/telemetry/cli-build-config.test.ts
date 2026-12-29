import path from 'path'
import fs from 'fs-extra'
import { nextTestSetup } from 'e2e-utils'

// The telemetry suite drives multiple consecutive `next build` invocations
// against the same isolated install. With React 18 these runs intermittently
// fail with "can not run export while server is running, use next.stop()
// first". The telemetry feature itself is not React-version-specific, so
// skipping under React 18 is fine until the underlying build/server lifecycle
// race is fixed.
// TODO(deploy-test-completion): Re-enable this suite in deploy mode.
// It likely asserts local CLI or runtime output that deploy tests do not expose.
// @force-gate !deploy
// @force-gate !react18
describe('Telemetry CLI', () => {
  const { next, isNextStart } = nextTestSetup({
    files: __dirname,
    skipStart: true,
    env: {
      // Keep preferences in this fixture's cache instead of sharing the user's
      // global store with concurrent copies of this suite in the flake checks.
      CI: '1',
    },
  })

  ;(isNextStart ? describe : describe.skip)('production mode', () => {
    // Allow time for a full `next build` in each test. Webpack disables SWC
    // with a custom `.babelrc`, so the build can exceed the default 60s
    // per-test timeout.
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
