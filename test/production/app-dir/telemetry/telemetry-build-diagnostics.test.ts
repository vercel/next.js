import path from 'path'
import fs from 'fs-extra'
import { nextTestSetup } from 'e2e-utils'

// The telemetry suite drives multiple consecutive `next build` invocations
// against the same isolated install. With React 18 these runs intermittently
// fail with "can not run export while server is running, use next.stop()
// first". The telemetry feature itself is not React-version-specific, so
// skipping under React 18 is fine until the underlying build/server lifecycle
// race is fixed.
// These cases inspect diagnostic output from local builds.
// @force-gate !deploy
// @force-gate !react18
describe('Telemetry CLI', () => {
  const { next, isNextStart, isTurbopack } = nextTestSetup({
    files: path.join(__dirname, '../../../e2e/telemetry'),
    skipStart: true,
    env: {
      // Keep preferences in this fixture's cache instead of sharing the user's
      // global store with concurrent copies of this suite in the flake checks.
      CI: '1',
    },
  })

  ;(isNextStart ? describe : describe.skip)('production mode', () => {
    // Allow time for a full `next build` in each test.
    jest.setTimeout(180 * 1000)

    it('emits event when swc fails to load', async () => {
      await fs.remove(path.join(next.testDir, '.next'))
      const { cliOutput } = await next.build({
        env: {
          NODE_OPTIONS: '--no-addons',
          NEXT_TELEMETRY_DEBUG: '1',
        },
      })
      expect(cliOutput).toMatch(/NEXT_SWC_LOAD_FAILURE/)
      expect(cliOutput).toContain(
        `"nextVersion": "${require('next/package.json').version}"`
      )
      expect(cliOutput).toContain(`"arch": "${process.arch}"`)
      expect(cliOutput).toContain(`"platform": "${process.platform}"`)
      expect(cliOutput).toContain(`"nodeVersion": "${process.versions.node}"`)
    })

    it('logs completed `next build` with warnings', async () => {
      await fs.rename(
        path.join(next.testDir, 'pages', 'warning.skip'),
        path.join(next.testDir, 'pages', 'warning.js')
      )
      const { cliOutput } = await next.build({
        env: {
          NEXT_TELEMETRY_DEBUG: '1',
        },
      })
      await fs.rename(
        path.join(next.testDir, 'pages', 'warning.js'),
        path.join(next.testDir, 'pages', 'warning.skip')
      )

      if (!isTurbopack) {
        expect(cliOutput).toMatch(/Compiled with warnings/)
      }
      expect(cliOutput).toMatch(/NEXT_BUILD_COMPLETED/)
    })

    it('detects tests correctly for `next build`', async () => {
      await fs.rename(
        path.join(next.testDir, 'pages', 'hello.test.skip'),
        path.join(next.testDir, 'pages', 'hello.test.js')
      )
      const { cliOutput } = await next.build({
        env: {
          NEXT_TELEMETRY_DEBUG: '1',
        },
      })
      await fs.rename(
        path.join(next.testDir, 'pages', 'hello.test.js'),
        path.join(next.testDir, 'pages', 'hello.test.skip')
      )

      const event1 = /NEXT_BUILD_COMPLETED[\s\S]+?{([\s\S]+?)}/
        .exec(cliOutput)
        .pop()
      expect(event1).toMatch(/hasDunderPages.*?true/)
      expect(event1).toMatch(/hasTestPages.*?true/)

      const event2 = /NEXT_BUILD_OPTIMIZED[\s\S]+?{([\s\S]+?)}/
        .exec(cliOutput)
        .pop()
      expect(event2).toMatch(/hasDunderPages.*?true/)
      expect(event2).toMatch(/hasTestPages.*?true/)
    })

    it('detects correct cli session defaults', async () => {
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

    it('detect static 404 correctly for `next build`', async () => {
      const { cliOutput } = await next.build({
        env: { NEXT_TELEMETRY_DEBUG: '1' },
      })

      const event1 = /NEXT_BUILD_OPTIMIZED[\s\S]+?{([\s\S]+?)}/
        .exec(cliOutput)
        .pop()
      expect(event1).toMatch(/hasStatic404.*?true/)
    })

    it('detect page counts correctly for `next build`', async () => {
      const { cliOutput } = await next.build({
        env: { NEXT_TELEMETRY_DEBUG: '1' },
      })

      const event1 = /NEXT_BUILD_OPTIMIZED[\s\S]+?{([\s\S]+?)}/
        .exec(cliOutput)
        .pop()
      expect(event1).toMatch(/"staticPropsPageCount": 2/)
      expect(event1).toMatch(/"serverPropsPageCount": 2/)
      expect(event1).toMatch(/"ssrPageCount": 3/)
      expect(event1).toMatch(/"staticPageCount": 5/)
      expect(event1).toMatch(/"totalPageCount": 12/)
      expect(event1).toMatch(/"totalAppPagesCount": 3/)
      expect(event1).toMatch(/"staticAppPagesCount": 3/)
      expect(event1).toMatch(/"serverAppPagesCount": 0/)
      expect(event1).toMatch(/"edgeRuntimeAppCount": 0/)
      expect(event1).toMatch(/"edgeRuntimePagesCount": 2/)
    })
  })
})
