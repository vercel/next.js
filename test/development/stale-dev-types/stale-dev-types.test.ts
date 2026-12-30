import { nextTestSetup } from 'e2e-utils'
import {
  DEV_VALIDATOR,
  FIXTURE_DIR,
  waitForDevValidator,
} from './stale-dev-types-test-utils'

describe('stale-dev-types', () => {
  describe('next build with the TypeScript API', () => {
    const { next } = nextTestSetup({
      files: FIXTURE_DIR,
      nextConfig: {
        experimental: {
          useTypeScriptCli: false,
        },
      },
    })

    it('should not fail build when .next/dev has stale types from deleted routes', async () => {
      // Step 1: Wait for dev server to generate .next/dev/types/validator.ts
      // that references temp-route
      await waitForDevValidator(next, '/temp-route', 'temp-route/page')

      // Step 2: Stop dev server
      await next.stop()

      // Step 3: Delete the temp-route (simulating user deleting a route)
      await next.deleteFile('app/temp-route/page.tsx')

      // Verify .next/dev/types/validator.ts still references deleted route (stale)
      const staleValidator = await next.readFile(DEV_VALIDATOR)
      expect(staleValidator).toContain('temp-route/page')

      // Step 4: Run build - should NOT fail due to stale .next/dev types
      const { exitCode, cliOutput } = await next.build()

      // Build should succeed - stale dev types should be excluded from type checking
      expect(cliOutput).not.toContain(
        "Cannot find module '../../../app/temp-route/page"
      )
      expect(exitCode).toBe(0)
    })
  })

  describe('next build with the TypeScript CLI', () => {
    const { next } = nextTestSetup({
      files: FIXTURE_DIR,
    })

    it('should not fail build when .next/dev has stale types from deleted routes', async () => {
      await waitForDevValidator(next, '/temp-route', 'temp-route/page')
      await next.stop()
      await next.deleteFile('app/temp-route/page.tsx')

      // The TypeScript CLI checks every file the tsconfig includes, so the
      // stale .next/dev/types must be pruned before type checking.
      const { exitCode, cliOutput } = await next.build()

      expect(cliOutput).not.toContain(
        "Cannot find module '../../../app/temp-route/page"
      )
      expect(exitCode).toBe(0)
      expect(await next.hasFile('.next/dev/types')).toBe(false)
      expect(await next.hasFile('.next/dev')).toBe(true)
    })
  })
})
