import { FileRef, nextTestSetup, isNextDev } from 'e2e-utils'
import { join } from 'path'

export const files = {
  pages: new FileRef(join(__dirname, 'pages')),
  'next.config.js': new FileRef(join(__dirname, 'next.config.js')),
}

export function runBuildValidationTests(
  cases: {
    name: string
    page: string
    fixture: string
    message: string | RegExp
  }[]
) {
  describe('Dynamic Optional Routing - build validation', () => {
    describe.each(cases)('$name', ({ page, fixture, message }) => {
      const { next } = nextTestSetup({
        files: {
          ...files,
          [page]: new FileRef(join(__dirname, 'fixtures', fixture)),
        },
        skipStart: true,
      })

      it('should fail to build', async () => {
        if (isNextDev) {
          // These build diagnostics also run in the dev test matrix.
          const { exitCode } = await next.build()
          expect(exitCode).toBe(1)
        } else {
          await expect(next.start()).rejects.toThrow()
        }
        expect(next.cliOutput).toMatch(message)
      }, 240_000)
    })
  })
}
