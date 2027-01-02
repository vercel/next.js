import { join } from 'path'
import { utimes } from 'fs/promises'
import execa from 'execa'
import { nextTestSetup, type NextInstance } from 'e2e-utils'
import {
  FIXTURE_DIR,
  runTypegen,
  waitForValidator,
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

    it('should not leave stale types that fail type checking', async () => {
      await waitForValidator(next, '/before', 'before/layout')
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

    it('should not leave stale types that fail type checking', async () => {
      await waitForValidator(next, '/temp-route', 'temp-route/page')
      await next.stop()
      await next.deleteFile('app/temp-route/page.tsx')

      await runTypegen(next)

      const { exitCode, output } = await runTsc(next)
      expect(output).not.toContain('app/temp-route/page')
      expect(output).not.toContain('TS2307')
      expect(exitCode).toBe(0)
    })
  })

  describe('next typegen with temporary files of interrupted writes', () => {
    const { next } = nextTestSetup({
      files: FIXTURE_DIR,
    })

    it('should remove only the stale temporary files', async () => {
      await waitForValidator(next, '/temp-route', 'temp-route/page')
      await next.stop()

      // Left behind by a process killed between writing and renaming.
      const orphaned = '.next/types/.tmp/routes.d.ts.1.00000000.tmp'
      // Stands in for a pending write of another running process.
      const pending = '.next/types/.tmp/routes.d.ts.2.11111111.tmp'
      await next.patchFile(orphaned, 'export {}\n')
      await next.patchFile(pending, 'export {}\n')
      const anHourAgo = new Date(Date.now() - 60 * 60 * 1000)
      await utimes(join(next.testDir, orphaned), anHourAgo, anHourAgo)

      await runTypegen(next)

      expect(await next.hasFile(orphaned)).toBe(false)
      expect(await next.hasFile(pending)).toBe(true)
    })
  })
})
