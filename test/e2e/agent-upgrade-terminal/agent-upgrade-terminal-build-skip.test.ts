import stripAnsi from 'strip-ansi'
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
    const { inTerminal, splitAtMenu, startBuild, childPids } = cli

    it(
      'shows build output after Skip',
      inTerminal(async () => {
        await startBuild()
        cli.terminal.write(SKIP)
        expect(await cli.exit).toMatchObject({ exitCode: 0 })

        const [beforeMenu, , after] = splitAtMenu()
        expect(beforeMenu).toContain('UPGRADE_TERMINAL_CONFIG_LOADED')
        expect(after).toContain('Compiled successfully')
        // Steps the spinner shows on a terminal print a line instead.
        expect(stripAnsi(after)).toMatch(
          /✓ Collecting page data using \d+ workers? in /
        )
        expect(stripAnsi(after)).toMatch(/✓ Finalizing page optimization in /)
      }),
      BUILD_TIMEOUT
    )

    it(
      'waits for Skip before completing generate-env',
      inTerminal(async () => {
        await startBuild(['--experimental-build-mode', 'generate-env'])
        // The build child finished; the CLI still waits for an answer.
        await retry(
          () => expect(childPids(cli.terminal.pid)).toEqual([]),
          60_000
        )
        expect(cli.exited).toBe(false)
        cli.terminal.write(SKIP)
        expect(await cli.exit).toMatchObject({ exitCode: 0 })
      })
    )
  })
})
