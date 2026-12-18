import execa from 'execa'
import { nextTestSetup, type NextInstance } from 'e2e-utils'
import {
  FIXTURE_DIR,
  VALIDATOR,
  runTypegen,
  waitForValidator,
} from './stale-dev-types-test-utils'

// Runs the app's own `next` install, so React resolves from the app (like
// `next.build()`). Unlike `next.build()`, it can run while `next dev` runs.
async function runBuild(next: NextInstance) {
  const env = { ...process.env, __NEXT_TEST_MODE: 'true' }
  // Let Next.js decide the environment.
  delete env.NODE_ENV
  const result = await execa(
    'pnpm',
    ['next', 'build', ...(process.env.IS_WEBPACK_TEST ? ['--webpack'] : [])],
    { cwd: next.testDir, env, extendEnv: false, reject: false }
  )
  const output = `${result.stdout}${result.stderr}`
  // Prints the command output on failure.
  expect({
    code: result.exitCode,
    output: result.exitCode === 0 ? '' : output,
  }).toEqual({ code: 0, output: '' })
}

describe('stale-dev-types', () => {
  describe.each([
    ['typegen', runTypegen],
    ['build', runBuild],
  ])('next %s while next dev is running', (_, runCommand) => {
    const { next } = nextTestSetup({
      files: FIXTURE_DIR,
    })

    it('should keep the dev types of the running dev server', async () => {
      await waitForValidator(next, '/temp-route', 'temp-route/page')
      // Stands in for the mode-specific types `next dev` writes to
      // .next/dev/types (`env.d.ts`, webpack type guards).
      const devTypesFile = '.next/dev/types/env.d.ts'
      await next.patchFile(devTypesFile, 'export {}\n')
      // Stands in for a pending atomic write of the running dev server, which
      // neither the build's clean nor the stale temp file cleanup may remove.
      const pendingTempFile = '.next/types/.tmp/routes.d.ts.1.00000000.tmp'
      await next.patchFile(pendingTempFile, 'export {}\n')

      await runCommand(next)

      // The running dev server owns .next/dev/types and keeps them up to date.
      expect(await next.hasFile(devTypesFile)).toBe(true)
      expect(await next.hasFile(pendingTempFile)).toBe(true)
      expect(await next.readFile(VALIDATOR)).toContain('temp-route/page')
    })
  })
})
