import fs from 'fs/promises'
import path from 'path'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// `turbopack.root` is only used by Turbopack.
// @force-gate turbopack
describe('turbopack-root-containment', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  afterEach(async () => {
    await next.stop()
  })

  /**
   * Starts `next dev` with the given root and requests a page, which makes
   * Turbopack create its project. Returns the CLI output once it contains the
   * expected message.
   */
  async function startWithRoot(root: string, expected: string) {
    // The dev server exits with the configuration error, either before or
    // after it reports Ready. The output assertion below checks the reason.
    await next.start({ env: { TEST_TURBOPACK_ROOT: root } }).catch(() => {})
    await next.fetch('/').catch(() => {})
    await retry(() => {
      expect(next.cliOutput).toContain(expected)
    }, 10_000)
    return next.cliOutput
  }

  it('serves pages when turbopack.root is the project directory', async () => {
    await next.start({
      env: { TEST_TURBOPACK_ROOT: await fs.realpath(next.testDir) },
    })
    const html = await next.render('/')
    expect(html).toContain('hello world')
    expect(next.cliOutput).not.toContain('TurbopackInternalError')
  })

  it('reports a configuration error when turbopack.root is a symlink to a parent directory', async () => {
    const realParent = path.dirname(await fs.realpath(next.testDir))
    const symlinkRoot = `${next.testDir}-parent-symlink`
    // A junction avoids requiring Windows symlink privileges.
    await fs.symlink(realParent, symlinkRoot, 'junction')
    try {
      const cliOutput = await startWithRoot(
        symlinkRoot,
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
      const cliOutput = await startWithRoot(
        outsideRoot,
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
