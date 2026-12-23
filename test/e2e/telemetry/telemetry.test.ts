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
      DO_NOT_TRACK: '',
    },
  })

  it('can print telemetry status', async () => {
    const { stdout } = await next.runCommand(['telemetry'])
    expect(stdout).toMatch(/Status: .*/)
  })

  it('can enable telemetry with flag', async () => {
    const { stdout } = await next.runCommand(['telemetry', '--enable'], {
      env: {
        NEXT_TELEMETRY_DISABLED: '',
      },
    })
    expect(stdout).toMatch(/Success/)
    expect(stdout).toMatch(/Status: Enabled/)
  })

  it('can disable telemetry with flag', async () => {
    const { stdout } = await next.runCommand(['telemetry', '--disable'], {
      env: {
        NEXT_TELEMETRY_DISABLED: '',
      },
    })
    expect(stdout).toMatch(/Your preference has been saved/)
    expect(stdout).toMatch(/Status: Disabled/)
  })

  it('can enable telemetry without flag', async () => {
    const { stdout } = await next.runCommand(['telemetry', 'enable'], {
      env: {
        NEXT_TELEMETRY_DISABLED: '',
      },
    })
    expect(stdout).toMatch(/Success/)
    expect(stdout).toMatch(/Status: Enabled/)
  })

  it('can re-enable telemetry', async () => {
    const { stdout } = await next.runCommand(['telemetry', 'enable'], {
      env: {
        NEXT_TELEMETRY_DISABLED: '',
      },
    })
    expect(stdout).toMatch(/Success/)
    expect(stdout).toMatch(/Status: Enabled/)
  })

  it('can disable telemetry without flag', async () => {
    const { stdout } = await next.runCommand(['telemetry', 'disable'], {
      env: {
        NEXT_TELEMETRY_DISABLED: '',
      },
    })
    expect(stdout).toMatch(/Your preference has been saved/)
    expect(stdout).toMatch(/Status: Disabled/)
  })

  it('can re-disable telemetry', async () => {
    const { stdout } = await next.runCommand(['telemetry', 'disable'], {
      env: {
        NEXT_TELEMETRY_DISABLED: '',
      },
    })
    expect(stdout).toMatch(/already disabled/)
    expect(stdout).toMatch(/Status: Disabled/)
  })

  it('can disable telemetry with env NEXT_TELEMETRY_DISABLED', async () => {
    await next.runCommand(['telemetry', 'enable'])
    const { stdout } = await next.runCommand(['telemetry', 'status'], {
      env: {
        NEXT_TELEMETRY_DISABLED: '1',
      },
    })
    expect(stdout).toMatch(/Status: Disabled/)
  })

  it('can disable telemetry with env DO_NOT_TRACK', async () => {
    await next.runCommand(['telemetry', 'enable'])
    const disabled = await next.runCommand(['telemetry', 'status'], {
      env: {
        NEXT_TELEMETRY_DISABLED: '',
        DO_NOT_TRACK: '1',
      },
    })
    expect(disabled.stdout).toMatch(/Status: Disabled/)

    const enabled = await next.runCommand(['telemetry', 'status'], {
      env: {
        NEXT_TELEMETRY_DISABLED: '',
        DO_NOT_TRACK: '0',
      },
    })
    expect(enabled.stdout).toMatch(/Status: Enabled/)
  })
  ;(isNextStart ? describe : describe.skip)('production mode', () => {
    // Allow time for a full `next build` in each test. Webpack disables SWC
    // with a custom `.babelrc`, so the build can exceed the default 60s
    // per-test timeout.
    jest.setTimeout(180 * 1000)

    it('honors CLI telemetry opt-out and opt-in during subsequent builds', async () => {
      const log = path.join(next.testDir, 'telemetry-requests.log')
      const env = {
        // Exercise the separate CLI/build caches used by CI and Docker.
        CI: '1',
        NEXT_TELEMETRY_DISABLED: '',
        NEXT_TELEMETRY_DEBUG: '',
        NEXT_TEST_TELEMETRY_LOG: log,
        NODE_OPTIONS: '--require ./capture-telemetry.cjs',
      }

      try {
        const disabled = await next.runCommand(['telemetry', 'disable'], {
          env,
        })
        expect(disabled.code).toBe(0)
        expect(disabled.stdout).toContain('Status: Disabled')
        await fs.remove(log)

        const disabledBuild = await next.build({ env })
        expect(disabledBuild.exitCode).toBe(0)
        expect(await fs.pathExists(log)).toBe(false)

        const enabled = await next.runCommand(['telemetry', 'enable'], { env })
        expect(enabled.code).toBe(0)
        expect(enabled.stdout).toContain('Status: Enabled')
        await fs.remove(log)

        const enabledBuild = await next.build({ env })
        expect(enabledBuild.exitCode).toBe(0)
        // This positive control also verifies the real delivery path was observed.
        expect((await fs.readFile(log, 'utf8')).split('\n')).toContain(
          'NEXT_BUILD_COMPLETED'
        )
      } finally {
        await next.runCommand(['telemetry', 'enable'], { env })
      }
    })
  })
})
