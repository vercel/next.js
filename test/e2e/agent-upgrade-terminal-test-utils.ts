import { execFileSync } from 'child_process'
import path from 'path'
import fs from 'fs-extra'
import stripAnsi from 'strip-ansi'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// The subset of node-pty used here; it is installed into the test app.
type IPty = {
  pid: number
  onData(listener: (data: string) => void): void
  onExit(listener: (event: { exitCode: number; signal?: number }) => void): void
  write(data: string): void
  resize(columns: number, rows: number): void
  kill(signal?: string): void
}

// The menu takes the alternate screen while it is open, so these sequences
// split output into before, behind, and after the menu.
const MENU_OPENED = '\x1b[?1049h'
export const MENU_CLOSED = '\x1b[?1049l'

// Down selects Skip instead of the default Upgrade now; Return confirms it.
export const SKIP = '\x1b[B\r'

// Full builds can take longer than the default test timeout.
export const BUILD_TIMEOUT = 180_000

export function setupAgentUpgradeTerminal(files: string) {
  const { next } = nextTestSetup({
    files,
    skipStart: true,
    dependencies: {
      // The first release with Linux prebuilds, so CI does not compile it.
      'node-pty': '1.2.0-beta.15',
    },
  })

  let terminal: IPty | undefined
  let output: string
  let exit: Promise<{ exitCode: number; signal?: number }>
  let exited: boolean
  let passed: boolean

  // Run the app's installed Next.js CLI in a PTY, so the test exercises real
  // TTY output and menu input with the same React instance as the app.
  // next.start() pipes stdio, so the menu would never show, and it waits for a
  // Ready line that the menu holds back.
  function launch(args: string[], envOverrides: NodeJS.Dict<string> = {}) {
    output = ''
    exited = false
    passed = false

    // Copy the runner's environment so test-only changes stay in this child.
    // next.env is what the harness passes to its own CLI runs, e.g.
    // NEXT_PRIVATE_LOCAL_DEV, which keeps this test file out of type checks.
    const env = { ...process.env, ...next.env }

    // node-pty passes TERM on as the terminal name; override an inherited
    // TERM=dumb so the menu stays available.
    env.TERM = 'xterm-256color'

    // Show a deterministic human menu even under an agent or CI.
    env.__NEXT_AGENT_UPGRADE_FORCE_TERMINAL_FOR_TESTING = '1'

    // Pin the upgrade to this locally built Next.js CLI. This skips npm's
    // canary lookup and reaches the security guard deterministically.
    env.__NEXT_UPGRADE_EXPECTED_CLI_VERSION =
      require('next/package.json').version

    // An undefined value removes the variable.
    for (const [key, value] of Object.entries(envOverrides)) {
      if (value === undefined) {
        delete env[key]
      } else {
        env[key] = value
      }
    }

    const { spawn } = require(
      require.resolve('node-pty', { paths: [next.testDir] })
    ) as {
      spawn(
        file: string,
        args: string[],
        options: {
          cwd: string
          env: NodeJS.ProcessEnv
          cols: number
          rows: number
        }
      ): IPty
    }
    terminal = spawn(
      process.execPath,
      [
        require.resolve('next/dist/bin/next', { paths: [next.testDir] }),
        ...args,
      ],
      {
        cwd: next.testDir,
        env,
        cols: 80,
        rows: 24,
      }
    )

    // Capture terminal output for assertions and its exit for teardown.
    terminal.onData((data) => {
      output += data
    })
    exit = new Promise((resolve) => {
      terminal.onExit((event) => {
        exited = true
        resolve(event)
      })
    })
  }

  // Wraps a test body so the terminal output is printed if it fails or times
  // out, and CI logs show what the CLI did.
  function inTerminal(fn: () => Promise<void>) {
    return async () => {
      await fn()
      passed = true
    }
  }

  // The last lines of output as plain text, without escape sequences.
  function plainOutput() {
    return stripAnsi(output)
      .replace(/\r\n?/g, '\n')
      .split('\n')
      .slice(-200)
      .join('\n')
  }

  // Output before the menu, behind it, and after it closed, in that order.
  function splitAtMenu() {
    const opened = output.indexOf(MENU_OPENED)
    expect(opened).toBeGreaterThan(-1)
    const closed = output.indexOf(MENU_CLOSED, opened)
    expect(closed).toBeGreaterThan(-1)
    return [
      output.slice(0, opened),
      output.slice(opened, closed),
      output.slice(closed),
    ]
  }

  // Forget the previous test's CLI, so a setup failure does not print it.
  beforeEach(() => {
    terminal = undefined
  })

  afterEach(async () => {
    if (!terminal) {
      return
    }
    if (!passed) {
      console.log(
        `Terminal output (${exited ? JSON.stringify(await exit) : 'still running'}):\n${plainOutput()}`
      )
    }
    if (!exited) {
      terminal.kill('SIGTERM')
    }
    await exit
  })

  async function startBuild(
    args: string[] = [],
    envOverrides?: NodeJS.Dict<string>
  ) {
    // Keep a previous build's output from satisfying this build's checks.
    await fs.remove(path.join(next.testDir, '.next'))
    launch(['build', ...args], envOverrides)
    await retry(() => {
      expect(output).toContain('Upgrade now')
    }, 60_000)
  }

  // The build runs in a child of the CLI. Wait until it has written its
  // last artifacts and exited, while the menu is still open.
  async function waitForBuildBehindMenu() {
    await retry(() => {
      // Stop waiting if the CLI is gone; the check below reports it.
      if (exited) {
        return
      }
      expect(childPids(session.terminal.pid)).toEqual([])
    }, 150_000)
    expect(exited).toBe(false)
    // The marker is written near the end, so a failed build has none.
    expect(
      fs.existsSync(path.join(next.testDir, '.next/export-marker.json'))
    ).toBe(true)
  }

  function childPids(pid: number) {
    try {
      return execFileSync('pgrep', ['-P', String(pid)], {
        encoding: 'utf8',
      })
        .trim()
        .split('\n')
    } catch (error) {
      // pgrep exits with 1 when nothing matches.
      if ((error as { status?: number }).status === 1) {
        return []
      }
      throw error
    }
  }

  const session = {
    next,
    launch,
    inTerminal,
    splitAtMenu,
    startBuild,
    waitForBuildBehindMenu,
    childPids,
    get output() {
      return output
    },
    get terminal() {
      if (!terminal) {
        throw new Error('The terminal has not been launched')
      }
      return terminal
    },
    get exit() {
      return exit
    },
    get exited() {
      return exited
    },
  }
  return session
}
