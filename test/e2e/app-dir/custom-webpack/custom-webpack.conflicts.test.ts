import { isNextDev, nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

for (const conflictingFlag of ['--webpack', '--turbopack']) {
  // @force-gate webpack
  describe(`--custom-webpack with ${conflictingFlag}`, () => {
    const command = `pnpm next ${isNextDev ? 'dev' : 'build'} --custom-webpack ${conflictingFlag}`
    const { next } = nextTestSetup({
      files: __dirname,
      dependencies: {},
      buildCommand: command,
      startCommand: command,
      skipStart: true,
    })

    it('reports conflicting bundler flags', async () => {
      await next.start().catch(() => {})
      await retry(() => {
        expect(next.cliOutput).toContain('Multiple bundler flags set:')
        expect(next.cliOutput).toContain('--custom-webpack')
        expect(next.cliOutput).toContain(conflictingFlag)
      })
    }, 240_000)
  })
}

// @force-gate webpack
describe('--webpack with the TURBOPACK environment variable', () => {
  const command = `pnpm next ${isNextDev ? 'dev' : 'build'} --webpack`
  const { next } = nextTestSetup({
    files: __dirname,
    dependencies: {},
    env: {
      TURBOPACK: '1',
    },
    buildCommand: command,
    startCommand: command,
    skipStart: true,
  })

  it('reports the conflicting environment variable', async () => {
    await next.start().catch(() => {})
    await retry(() => {
      expect(next.cliOutput).toContain('Multiple bundler flags set:')
      expect(next.cliOutput).toContain('--webpack (CLI flag)')
      expect(next.cliOutput).toContain('TURBOPACK=1 (environment variable)')
      // Test harness variables such as IS_WEBPACK_TEST may also be listed.
      expect(next.cliOutput).toMatch(
        /edit your command or your package\.json script, or unset the (TURBOPACK environment variable|conflicting environment variables \(TURBOPACK)/
      )
    })
  }, 240_000)
})
