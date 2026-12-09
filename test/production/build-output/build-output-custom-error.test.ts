import { nextTestSetup } from 'e2e-utils'
import { join } from 'path'

describe('Build Output', () => {
  describe('Custom Error Output', () => {
    const { next } = nextTestSetup({
      files: join(__dirname, 'fixtures', 'with-error'),
      skipStart: true,
    })

    it('should not include custom app', async () => {
      const { cliOutput: stdout } = await next.build()

      expect(stdout).toMatch(/\//)
      expect(stdout).toMatch(/ƒ \/404/)

      expect(stdout).not.toContain(' /_document')
      expect(stdout).not.toContain(' /_app')
      expect(stdout).not.toContain('<buildId>')

      expect(stdout).not.toContain(' /_error')
      expect(stdout).toContain('○ /')
    })
  })
})
