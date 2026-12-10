import stripAnsi from 'strip-ansi'
import { findPort, retry } from 'next-test-utils'
import {
  MENU_CLOSED,
  SKIP,
  setupAgentUpgradeTerminal,
} from '../agent-upgrade-terminal-test-utils'

// This test drives a local interactive CLI, which deployments cannot expose.
// @force-gate !deploy
describe('agent upgrade terminal', () => {
  // @force-gate dev
  describe('dev', () => {
    const cli = setupAgentUpgradeTerminal(__dirname)
    const { next, launch, inTerminal, splitAtMenu } = cli

    let port: number

    beforeEach(async () => {
      port = await findPort()
      launch(['dev', '-p', String(port), '-H', '127.0.0.1'])

      // Start each test only after the menu is visible and ready for input.
      await retry(() => {
        expect(cli.output).toContain('Upgrade now')
      }, 30_000)

      // The menu can appear before dev is ready; prove it is serving before
      // testing how each choice affects the running server.
      await retry(async () => {
        const response = await fetch(`http://127.0.0.1:${port}/`)
        expect(response.status).toBe(200)
        expect(await response.text()).toContain('hello world')
      }, 60_000)
    })

    it(
      'holds dev logs behind the menu and shows all of them after Skip',
      inTerminal(async () => {
        // The dev server shares the terminal's stdin with the menu.
        const tty = await fetch(`http://127.0.0.1:${port}/tty`)
        expect(await tty.json()).toEqual({ stdin: true })

        for (let n = 1; n <= 5; n++) {
          const response = await fetch(`http://127.0.0.1:${port}/log?n=${n}`)
          expect(response.status).toBe(200)
        }

        cli.terminal.write(SKIP)
        await retry(() => {
          expect(cli.output).toContain('UPGRADE_TERMINAL_LOG 5')
        }, 15_000)

        const [beforeMenu, menu, after] = splitAtMenu()
        // Config output precedes the menu, which takes the alternate screen.
        expect(beforeMenu).toContain('UPGRADE_TERMINAL_CONFIG_LOADED')
        expect(menu).not.toContain('UPGRADE_TERMINAL_CONFIG_LOADED')
        // Requests served while the menu was open log only after Skip.
        expect(menu).not.toContain('UPGRADE_TERMINAL_ROUTE_RENDERED')
        expect(menu).not.toContain('UPGRADE_TERMINAL_LOG')
        expect(after).toContain('UPGRADE_TERMINAL_ROUTE_RENDERED')
        expect(after.match(/UPGRADE_TERMINAL_LOG \d/g)).toEqual(
          [1, 2, 3, 4, 5].map((n) => `UPGRADE_TERMINAL_LOG ${n}`)
        )

        // Dev keeps serving, with output going straight to the terminal again.
        const response = await fetch(`http://127.0.0.1:${port}/log?n=6`)
        expect(response.status).toBe(200)
        await retry(() => {
          expect(cli.output).toContain('UPGRADE_TERMINAL_LOG 6')
        }, 15_000)
        expect(cli.exited).toBe(false)
      })
    )

    // Choosing Upgrade must reject prereleases rather than looking up npm.
    // @force-gate prerelease
    it(
      'stops dev on Upgrade now without showing held output',
      inTerminal(async () => {
        const response = await fetch(`http://127.0.0.1:${port}/log?n=1`)
        expect(response.status).toBe(200)

        cli.terminal.write('\r')
        // Security upgrades reject canary releases, so the upgrade CLI exits
        // with an error after the dev server shuts down.
        expect(await cli.exit).toMatchObject({ exitCode: 1 })
        expect(cli.output).toContain(
          'Security advisories target stable versions'
        )

        // Output from the stopped server is dropped, not shown before upgrading.
        expect(cli.output).not.toContain('UPGRADE_TERMINAL_LOG')
        expect(cli.output).not.toContain('UPGRADE_TERMINAL_ROUTE_RENDERED')
        await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow()
      })
    )

    it(
      'stops dev when Ctrl+C is pressed in the menu',
      inTerminal(async () => {
        cli.terminal.write('\x03')
        expect(await cli.exit).toMatchObject({ exitCode: 130 })
        expect(splitAtMenu()[2]).toContain('UPGRADE_TERMINAL_ROUTE_RENDERED')
        await expect(fetch(`http://127.0.0.1:${port}/`)).rejects.toThrow()
      })
    )

    it(
      'closes the menu and shows all output when dev crashes',
      inTerminal(async () => {
        await fetch(`http://127.0.0.1:${port}/crash`).catch(() => {})
        expect(await cli.exit).toMatchObject({ exitCode: 1 })

        // Compare lengths instead of the text to keep failures readable.
        const after = splitAtMenu()[2]
        const longestRun = Math.max(
          0,
          ...(after.match(/x{1024,}/g) ?? []).map((run) => run.length)
        )
        expect(longestRun).toBeGreaterThanOrEqual(200 * 1024)
        expect(after).toContain('UPGRADE_TERMINAL_CRASH_END')
      })
    )

    it(
      'keeps the menu working after dev restarts',
      inTerminal(async () => {
        const pid = await (await fetch(`http://127.0.0.1:${port}/pid`)).text()

        // Changing the config restarts dev while the menu is open.
        await next.patchFile(
          'next.config.js',
          (content) => `${content}\n// restart\n`,
          async () => {
            // A new pid means the old server process exited.
            await retry(async () => {
              const response = await fetch(`http://127.0.0.1:${port}/pid`)
              expect(await response.text()).not.toBe(pid)
            }, 60_000)
            const response = await fetch(`http://127.0.0.1:${port}/log?n=1`)
            expect(response.status).toBe(200)

            cli.terminal.write(SKIP)
            await retry(() => {
              expect(splitAtMenu()[2]).toContain('UPGRADE_TERMINAL_LOG 1')
            }, 15_000)
          }
        )
        expect(cli.exited).toBe(false)
      })
    )

    it(
      'sizes code frames to the terminal after it is resized',
      inTerminal(async () => {
        cli.terminal.write(SKIP)
        await retry(() => {
          expect(cli.output).toContain(MENU_CLOSED)
        }, 15_000)

        // Logs an error and returns the width of its widest code frame line.
        async function codeFrameWidth() {
          const start = cli.output.length
          const response = await fetch(`http://127.0.0.1:${port}/width`)
          expect(response.status).toBe(200)
          let frameLines: string[] = []
          await retry(() => {
            frameLines = stripAnsi(cli.output.slice(start))
              .split(/\r?\n/)
              .filter((line) => /^\s*>?\s*\d+ \|/.test(line))
            expect(frameLines.length).toBeGreaterThan(0)
          }, 15_000)
          return Math.max(...frameLines.map((line) => line.length))
        }

        // The terminal starts at 80 columns, wider than it will be resized to.
        expect(await codeFrameWidth()).toBeGreaterThan(50)

        cli.terminal.resize(50, 24)
        await retry(async () => {
          expect(await codeFrameWidth()).toBeLessThanOrEqual(50)
        }, 15_000)
      })
    )
  })
})
