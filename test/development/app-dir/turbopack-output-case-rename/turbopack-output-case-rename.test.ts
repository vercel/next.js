import fs from 'fs'
import path from 'path'
import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// Turbopack writes its output with the exact spelling of the output paths,
// also when a route's spelling changes back and forth in the same session.
describe('turbopack-output-case-rename', () => {
  const { next, isTurbopack } = nextTestSetup({
    files: __dirname,
  })

  // Only Turbopack writes the output this way.
  ;(isTurbopack ? describe : describe.skip)('case-only route rename', () => {
    function outputNames() {
      return fs.readdirSync(path.join(next.testDir, '.next/dev/server/app'))
    }

    /** Whether the output directory treats names that only differ in case as the same entry. */
    function isCaseInsensitive() {
      return fs.existsSync(path.join(next.testDir, '.next/dev/SERVER'))
    }

    async function expectOutputSpelling(route: string, other: string) {
      await retry(async () => {
        expect(await next.render(`/${route}`)).toContain('hello from foo')
      })
      await retry(async () => {
        const names = outputNames()
        expect(names).toContain(route)
        // On a case-sensitive file system, the output with the other spelling
        // is a distinct (stale) entry, which isn't removed in development.
        if (isCaseInsensitive()) {
          expect(names).not.toContain(other)
        }
      })
    }

    it('should write the output with the current spelling', async () => {
      await expectOutputSpelling('Foo', 'foo')
      await next.renameFolder('app/Foo', 'app/foo')
      await expectOutputSpelling('foo', 'Foo')
      await next.renameFolder('app/foo', 'app/Foo')
      await expectOutputSpelling('Foo', 'foo')
    })
  })
})
