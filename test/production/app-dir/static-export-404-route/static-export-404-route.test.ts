import { readFileSync } from 'fs'
import { join } from 'path'
import { FileRef, isNextStart, nextTestSetup, PatchedFileRef } from 'e2e-utils'

describe('static-export-404-route', () => {
  if (!isNextStart) {
    test('build test should not run during dev test run', () => {})
    return
  }

  describe('with trailingSlash', () => {
    const { next } = nextTestSetup({
      files: __dirname,
      skipStart: true,
    })

    beforeAll(async () => {
      const { exitCode } = await next.build()
      expect(exitCode).toBe(0)
    })

    it('exports the /404 route as 404/index.html', () => {
      const html = readFileSync(
        join(next.testDir, 'out/404/index.html'),
        'utf8'
      )
      expect(html).toContain('custom 404 route')
    })

    it('exports the /404 route as 404.html', () => {
      const html = readFileSync(join(next.testDir, 'out/404.html'), 'utf8')
      expect(html).toContain('custom 404 route')
    })

    it('exports the /404 route RSC payload', () => {
      const payload = readFileSync(
        join(next.testDir, 'out/404/index.txt'),
        'utf8'
      )
      expect(payload).toContain('custom 404 route')
    })
  })

  describe('without trailingSlash', () => {
    const { next } = nextTestSetup({
      files: {
        app: new FileRef(join(__dirname, 'app')),
        'next.config.ts': new PatchedFileRef(
          join(__dirname, 'next.config.ts'),
          (content) => content.replace('trailingSlash: true,', '')
        ),
      },
      skipStart: true,
    })

    beforeAll(async () => {
      const { exitCode } = await next.build()
      expect(exitCode).toBe(0)
    })

    it('exports the /404 route as 404.html', () => {
      const html = readFileSync(join(next.testDir, 'out/404.html'), 'utf8')
      expect(html).toContain('custom 404 route')
    })
  })
})
