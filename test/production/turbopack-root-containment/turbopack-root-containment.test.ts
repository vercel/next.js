import fs from 'fs/promises'
import path from 'path'
import { nextTestSetup } from 'e2e-utils'

// `turbopack.root` is only used by Turbopack.
// @force-gate turbopack
describe('turbopack-root-containment', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  it('builds when turbopack.root is the project directory', async () => {
    const { exitCode, cliOutput } = await next.build({
      env: { TEST_TURBOPACK_ROOT: await fs.realpath(next.testDir) },
    })
    expect(cliOutput).not.toContain('TurbopackInternalError')
    expect(exitCode).toBe(0)
  })

  it('reports a configuration error when turbopack.root is a symlink to a parent directory', async () => {
    const realParent = path.dirname(await fs.realpath(next.testDir))
    const symlinkRoot = `${next.testDir}-parent-symlink`
    // A junction avoids requiring Windows symlink privileges.
    await fs.symlink(realParent, symlinkRoot, 'junction')
    try {
      const { exitCode, cliOutput } = await next.build({
        env: { TEST_TURBOPACK_ROOT: symlinkRoot },
      })
      expect(exitCode).not.toBe(0)
      expect(cliOutput).toContain(
        `is not inside the Turbopack root directory "${symlinkRoot}"`
      )
      expect(cliOutput).toContain(`resolves to "${realParent}"`)
      expect(cliOutput).toContain(
        'Symbolic links are not supported in `turbopack.root`'
      )
      expect(cliOutput).not.toContain('TurbopackInternalError')
      expect(cliOutput).not.toContain('distDirRoot must stay inside')
    } finally {
      await fs.unlink(symlinkRoot)
    }
  })

  it('reports a configuration error when turbopack.root does not contain the project', async () => {
    const outsideRoot = `${next.testDir}-outside`
    await fs.mkdir(outsideRoot, { recursive: true })
    try {
      const { exitCode, cliOutput } = await next.build({
        env: { TEST_TURBOPACK_ROOT: outsideRoot },
      })
      expect(exitCode).not.toBe(0)
      expect(cliOutput).toContain(
        `is not inside the Turbopack root directory "${outsideRoot}"`
      )
      expect(cliOutput).toContain(
        'must be the project directory or one of its parent directories'
      )
      expect(cliOutput).not.toContain('Symbolic links are not supported')
      expect(cliOutput).not.toContain('TurbopackInternalError')
      expect(cliOutput).not.toContain('distDirRoot must stay inside')
    } finally {
      await fs.rm(outsideRoot, { recursive: true, force: true })
    }
  })
})
