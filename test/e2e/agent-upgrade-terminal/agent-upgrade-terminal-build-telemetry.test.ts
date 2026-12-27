import path from 'path'
import fs from 'fs-extra'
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
    const { next, inTerminal, startBuild } = cli

    it(
      'keeps the menu quiet when .env opts out of telemetry',
      inTerminal(async () => {
        const log = path.join(next.testDir, 'telemetry.log')
        await fs.writeFile(
          path.join(next.testDir, '.env'),
          'NEXT_TELEMETRY_DISABLED=1\n'
        )
        try {
          // Only .env opts out, and a preload logs what would be sent.
          await startBuild([], {
            NEXT_TELEMETRY_DISABLED: undefined,
            DO_NOT_TRACK: undefined,
            NODE_OPTIONS: `${process.env.NODE_OPTIONS ?? ''} --require ${path.join(next.testDir, 'telemetry-hook.cjs')}`,
            UPGRADE_TERMINAL_TELEMETRY_LOG: log,
          })
          cli.terminal.write(SKIP)
          expect(await cli.exit).toMatchObject({ exitCode: 0 })
          const events = (await fs.pathExists(log))
            ? await fs.readFile(log, 'utf8')
            : ''
          expect(events).not.toContain('NEXT_AGENT_UPGRADE')
        } finally {
          await fs.remove(path.join(next.testDir, '.env'))
          await fs.remove(log)
        }
      }),
      BUILD_TIMEOUT
    )
  })
})
