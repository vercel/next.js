import fs from 'fs/promises'
import path from 'path'
import { nextTestSetup } from 'e2e-utils'
import { listDistDir as listDistDirIn } from '../../clean-distdir.util'

// Turbopack writes its output with the exact spelling of the output paths.
// After a case-only rename of a route, a rebuild with
// `experimental.clearAfterBuild` (which doesn't clean the distDir upfront)
// must produce the output with the new spelling: on a case-insensitive file
// system (e.g. on Windows), the existing directory and files with the old
// spelling are corrected, and on a case-sensitive file system they are
// removed as stale output.
describe('clean-distdir-case-rename', () => {
  const { next, isNextDeploy, isTurbopack } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  // `experimental.clearAfterBuild` only applies to Turbopack builds, and the
  // test inspects the local distDir.
  ;(isNextDeploy || !isTurbopack ? describe.skip : describe)(
    'case-only route rename',
    () => {
      function listDistDir() {
        return listDistDirIn(path.join(next.testDir, '.next'), [
          'cache',
          'diagnostics',
          'lock',
          'trace',
          'trace-build',
          'types',
        ])
      }

      it('should write the output with the new spelling', async () => {
        expect((await next.build()).exitCode).toBe(0)
        expect(listDistDir()).toContain('server/app/Foo/page.js')

        await next.renameFolder('app/Foo', 'app/foo')
        // Also change the spelling of an output file, so that correcting the
        // spelling of a file is covered independently of its directory.
        await fs.rename(
          path.join(next.testDir, '.next/server/app/Foo/page.js'),
          path.join(next.testDir, '.next/server/app/Foo/Page.js')
        )

        expect((await next.build()).exitCode).toBe(0)
        const output = listDistDir()
        expect(output).toContain('server/app/foo/page.js')
        expect(output.filter((entry) => entry.includes('Foo'))).toEqual([])
        expect(output).not.toContain('server/app/foo/Page.js')

        await next.start({ skipBuild: true })
        try {
          expect(await next.render('/foo')).toContain('hello from foo')
        } finally {
          await next.stop()
        }
      })
    }
  )
})
