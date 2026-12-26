import { FileRef, nextTestSetup } from 'e2e-utils'
import fs from 'fs'
import path from 'path'

const STAGING_DIR = '_for_deletion_'
const DELAYED = 'delaying background deletion'

function fixture(name: string) {
  const dir = path.join(__dirname, 'fixtures', name)
  return {
    ...Object.fromEntries(
      fs
        .readdirSync(dir)
        .map((entry) => [entry, new FileRef(path.join(dir, entry))])
    ),
    'delay-deletion.js': new FileRef(path.join(__dirname, 'delay-deletion.js')),
  }
}

describe('clean-distdir-background', () => {
  describe('pages router', () => {
    const { next, isTurbopack } = nextTestSetup({
      files: fixture('pages-router'),
      skipStart: true,
    })

    // tsconfig.json includes the files of both directories.
    it.each([
      { distDir: '.next', isHidden: true },
      { distDir: 'build', isHidden: false },
    ])(
      'should not type check or trace the previous build output in $distDir',
      async ({ distDir, isHidden }) => {
        const env = { TEST_DIST_DIR: distDir }
        const first = await next.build({ env })
        expect(first.exitCode).toBe(0)

        // Left over from an interrupted build.
        await next.patchFile(`${distDir}/${STAGING_DIR}/old/stale.json`, '{}')

        const second = await next.build({ env })
        // E.g. type errors in moved files.
        expect(second.cliOutput).not.toContain(STAGING_DIR)
        expect(second.exitCode).toBe(0)

        expect(await next.hasFile(`${distDir}/${STAGING_DIR}`)).toBe(false)

        const trace = await next.readJSON(
          `${distDir}/server/pages/api/read.js.nft.json`
        )
        // The dynamic read traces the JSON files of the project.
        expect(trace.files).toContain('../../../../package.json')
        expect(
          trace.files.filter((file: string) => file.includes(STAGING_DIR))
        ).toEqual([])

        // Tools that scan the project while compiling could read the previous
        // output in a visible directory, so it's deleted before that.
        expect(second.cliOutput.includes(DELAYED)).toBe(isTurbopack && isHidden)
      }
    )
  })

  describe('app router', () => {
    const { next, isTurbopack } = nextTestSetup({
      files: fixture('app-router'),
      skipStart: true,
    })

    it('should delete the previous build output before runAfterProductionCompile', async () => {
      const first = await next.build()
      expect(first.exitCode).toBe(0)

      const second = await next.build()
      expect(second.exitCode).toBe(0)
      expect(second.cliOutput.includes(DELAYED)).toBe(isTurbopack)
      expect(second.cliOutput).toContain(
        'old output exists after compile: false'
      )
      expect(await next.hasFile(`.next/${STAGING_DIR}`)).toBe(false)
    })

    it('should delete in place when exporting to a custom distDir', async () => {
      await next.patchFile(
        'next.config.js',
        (content) =>
          content.replace(
            'module.exports = {',
            `module.exports = {\n  output: 'export',\n  distDir: 'dist',`
          ),
        async () => {
          await next.build()
          const { exitCode, cliOutput } = await next.build()
          expect(exitCode).toBe(0)
          expect(cliOutput).not.toContain(DELAYED)
          expect(await next.hasFile(`.next/${STAGING_DIR}`)).toBe(false)
          expect(await next.hasFile('dist/index.html')).toBe(true)
        }
      )
    })
  })
})
