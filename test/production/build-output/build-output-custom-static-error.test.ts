import { nextTestSetup } from 'e2e-utils'
import { join } from 'path'

describe('Build Output', () => {
  describe('Custom Static Error Output', () => {
    const { next } = nextTestSetup({
      files: join(__dirname, 'fixtures', 'with-error-static'),
      skipStart: true,
    })

    it('should not specify /404 as lambda when static', async () => {
      const { cliOutput: stdout } = await next.build()
      expect(stdout).toContain('○ /404')
      expect(stdout).not.toContain('ƒ /_error')
      expect(stdout).not.toContain('<buildId>')
    })
  })
})
