import { nextTestSetup } from 'e2e-utils'
import { join } from 'path'

describe('Build Output', () => {
  describe('Custom App Output', () => {
    const { next } = nextTestSetup({
      files: join(__dirname, 'fixtures', 'with-app'),
      skipStart: true,
    })

    it('should not include custom error', async () => {
      const { cliOutput: stdout } = await next.build()

      expect(stdout).toMatch(/\//)
      expect(stdout).toMatch(/\/_app/)

      expect(stdout).not.toContain(' /_document')
      expect(stdout).not.toContain(' /_error')
      expect(stdout).not.toContain('<buildId>')

      expect(stdout).toContain(' /_app')
      expect(stdout).toContain('○ /')
    })
  })
})
