import execa from 'execa'
import { nextTestSetup, type NextInstance } from 'e2e-utils'
import {
  FIXTURE_DIR,
  runTypegen,
  waitForDevValidator,
} from './stale-dev-types-test-utils'

async function runTsc(next: NextInstance) {
  const result = await execa('pnpm', ['tsc', '--noEmit'], {
    cwd: next.testDir,
    reject: false,
  })
  return {
    exitCode: result.exitCode,
    output: `${result.stdout}${result.stderr}`,
  }
}

async function moveBeforeRouteToAfter(next: NextInstance) {
  const layout = await next.readFile('app/before/layout.tsx')
  const page = await next.readFile('app/before/page.tsx')
  await next.patchFile(
    'app/after/layout.tsx',
    layout.replaceAll("'/before'", "'/after'")
  )
  await next.patchFile('app/after/page.tsx', page)
  await next.deleteFile('app/before')
}

describe('stale-dev-types', () => {
  describe('next typegen after moving a route', () => {
    const { next } = nextTestSetup({
      files: FIXTURE_DIR,
    })

    it('should not leave stale dev types that fail type checking', async () => {
      await waitForDevValidator(next, '/before', 'before/layout')
      await next.stop()

      // Prints the TypeScript output on failure.
      expect(await runTsc(next)).toEqual({
        exitCode: 0,
        output: expect.any(String),
      })

      await moveBeforeRouteToAfter(next)
      await runTypegen(next)

      const { exitCode, output } = await runTsc(next)
      expect(output).not.toContain('app/before/')
      expect(output).not.toContain('TS2307')
      expect(output).not.toContain('TS2344')
      expect(exitCode).toBe(0)
    })
  })

  describe('next typegen after deleting a route', () => {
    const { next } = nextTestSetup({
      files: FIXTURE_DIR,
    })

    it('should not leave stale dev types that fail type checking', async () => {
      await waitForDevValidator(next, '/temp-route', 'temp-route/page')
      await next.stop()
      await next.deleteFile('app/temp-route/page.tsx')

      await runTypegen(next)

      const { exitCode, output } = await runTsc(next)
      expect(output).not.toContain('app/temp-route/page')
      expect(output).not.toContain('TS2307')
      expect(exitCode).toBe(0)
    })
  })
})
