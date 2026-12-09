import { nextTestSetup } from 'e2e-utils'
import {
  FIXTURE_DIR,
  VALIDATOR,
  waitForValidator,
} from './stale-dev-types-test-utils'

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
      // The custom distDir is replaced by the export, so the shared types
      // stay in .next.
      await waitForValidator(next, '/temp-route', 'temp-route/page')
      await next.stop()
      await next.deleteFile('app/temp-route/page.tsx')

      // With a custom export distDir, build artifacts and shared types are
      // written to .next while dev writes below the configured distDir.
      const { exitCode, cliOutput } = await next.build()

      expect(cliOutput).not.toContain(
        "Cannot find module '../../../app/temp-route/page"
      )
      expect(exitCode).toBe(0)
      expect(await next.hasFile('custom-out/dev/types')).toBe(false)
      expect(await next.readFile(VALIDATOR)).not.toContain('temp-route/page')
    })
  })
})
