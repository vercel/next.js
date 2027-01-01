import { retry } from 'next-test-utils'
import {
  BUILD_TIMEOUT,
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
      'reports a signal after the build finished as a failure',
      inTerminal(async () => {
        await startBuild()
        await waitForBuildBehindMenu()

        process.kill(cli.terminal.pid, 'SIGTERM')
        await retry(() => expect(cli.exited).toBe(true), 15_000)
        expect(await cli.exit).toMatchObject({ exitCode: 143 })
        // The menu gave the normal screen back.
        splitAtMenu()
      }),
      BUILD_TIMEOUT
    )

    it(
      'exits with 130 on Ctrl+C, without a NODE_ENV warning under --debug-prerender',
      inTerminal(async () => {
        // The CLI sets NODE_ENV for this flag; the build child inherits it and
        // must not mistake it for one the user set.
        await startBuild(['--debug-prerender'])
        cli.terminal.write('\x03')
        expect(await cli.exit).toMatchObject({ exitCode: 130 })
        expect(cli.output).not.toContain('non-standard "NODE_ENV" value')
      })
    )
  })
})
