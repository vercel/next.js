import { retry } from 'next-test-utils'
import {
  BUILD_TIMEOUT,
  SKIP,
  setupAgentUpgradeTerminal,
} from '../agent-upgrade-terminal-test-utils'

// This test drives a local interactive CLI, which deployments cannot expose.
// @force-gate !deploy
describe('agent upgrade terminal', () => {
  // @force-gate prod
  describe('build', () => {
    const cli = setupAgentUpgradeTerminal(__dirname)
    const { inTerminal, splitAtMenu, startBuild, waitForBuildBehindMenu } = cli

    it(
      'finishes the build behind the menu',
      inTerminal(async () => {
        await startBuild()
        await waitForBuildBehindMenu()
        expect(cli.output).not.toContain('Compiled successfully')

        // The menu still answers after the build exited, and the CLI exits
        // right away.
        cli.terminal.write(SKIP)
        await retry(() => expect(cli.exited).toBe(true), 15_000)
        expect(await cli.exit).toMatchObject({ exitCode: 0 })
        expect(splitAtMenu()[2]).toContain('Compiled successfully')
      }),
      BUILD_TIMEOUT
    )

    // Choosing Upgrade must reject prereleases rather than looking up npm.
    // @force-gate prerelease
    it(
      'stops the build before starting the upgrade',
      inTerminal(async () => {
        await startBuild()
        cli.terminal.write('\r')
        expect(await cli.exit).toMatchObject({ exitCode: 1 })
        expect(cli.output).toContain(
          'Security advisories target stable versions'
        )
        // Output from the stopped build is dropped.
        expect(splitAtMenu()[2]).not.toContain('Compiled successfully')
      })
    )
  })
})
