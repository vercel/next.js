import { nextTestSetup } from 'e2e-utils'
import { FIXTURE_DIR, waitForDevValidator } from './stale-dev-types-test-utils'

describe('stale-dev-types', () => {
  describe('next build with a custom export distDir', () => {
    const { next } = nextTestSetup({
      files: FIXTURE_DIR,
      nextConfig: {
        output: 'export',
        distDir: 'custom-out',
      },
    })

    it('should remove the dev types below the configured distDir', async () => {
      const validator = 'custom-out/dev/types/validator.ts'
      await waitForDevValidator(
        next,
        '/temp-route',
        'temp-route/page',
        validator
      )
      await next.stop()
      await next.deleteFile('app/temp-route/page.tsx')

      // With a custom export distDir, build artifacts are written to .next
      // while `next dev` writes its types below the configured distDir.
      const { exitCode, cliOutput } = await next.build()

      expect(cliOutput).not.toContain(
        "Cannot find module '../../../app/temp-route/page"
      )
      expect(exitCode).toBe(0)
      expect(await next.hasFile('custom-out/dev/types')).toBe(false)
    })
  })
})
