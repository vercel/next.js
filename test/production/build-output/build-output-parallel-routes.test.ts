import { nextTestSetup } from 'e2e-utils'
import { join } from 'path'

describe('Build Output', () => {
  describe('With Parallel Routes', () => {
    const { next } = nextTestSetup({
      files: join(__dirname, 'fixtures', 'with-parallel-routes'),
      skipStart: true,
    })

    it('should not have duplicate paths that resolve to the same route', async () => {
      const { cliOutput: stdout } = await next.build()
      expect(stdout.match(/○ \/root-page/g)!.length).toBe(1)
    })
  })
})
