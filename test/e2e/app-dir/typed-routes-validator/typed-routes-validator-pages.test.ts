import { nextTestSetup } from 'e2e-utils'
import { gate } from 'next-test-utils'

// TODO(deploy-test-completion): Re-enable this suite in deploy mode.
// It likely expects a local build failure instead of a successful deployment.
// @force-gate !deploy
describe('typed-routes-validator', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  // Type validation here explicitly runs local production builds.
  // @force-gate start
  describe('production mode', () => {
    it('should pass type checking with valid page exports', async () => {
      await next.patchFile(
        'app/test-page.tsx',
        `
    export default function TestPage() {
      return <div>Test Page</div>
    }

    export const dynamic = 'force-static'
    export const metadata = { title: 'Test' }
            `
      )

      const { exitCode } = await next.build()
      expect(exitCode).toBe(0)
    })

    it('should fail type checking with invalid page exports', async () => {
      await next.patchFile(
        'app/invalid/page.tsx',
        `
    // Missing default export
    export const metadata = { title: 'Invalid' }
            `
      )

      const { exitCode, cliOutput } = await next.build()
      // clean up before assertion just in case it fails
      await next.deleteFile('app/invalid/page.tsx')

      expect(exitCode).toBe(1)
      if (await gate('strictRouteTypes')) {
        expect(cliOutput).toMatch(
          /Type error: Type 'typeof import\(.*' does not satisfy the expected type 'AppPageConfig</
        )
      } else {
        expect(cliOutput).toMatch(
          /Type error: Type 'typeof import\(.*' does not satisfy the constraint 'AppPageConfig</
        )
      }
    })

    it('should pass type checking with valid page props', async () => {
      await next.patchFile(
        'app/valid/[id]/page.tsx',
        `
    export default function ValidPage(props: { params: Promise<{ id: string }> }) {
      return <div>Valid Page</div>
    }
            `
      )

      const { exitCode } = await next.build()
      // clean up before assertion just in case it fails
      await next.deleteFile('app/valid/[id]/page.tsx')

      expect(exitCode).toBe(0)
    })

    it('should fail type checking with invalid page props', async () => {
      await next.patchFile(
        'app/invalid/page.tsx',
        `
    export default function InvalidPage(props: { invalidProp: string }) {
      return <div>Invalid Page</div>
    }
            `
      )

      const { exitCode, cliOutput } = await next.build()
      // clean up before assertion just in case it fails
      await next.deleteFile('app/invalid/page.tsx')

      expect(exitCode).toBe(1)
      if (await gate('strictRouteTypes')) {
        expect(cliOutput).toMatch(
          /Type error: Type 'typeof import\(.*' does not satisfy the expected type 'AppPageConfig</
        )
      } else {
        // Non-strict AppPageConfig accepts any props. The per-page type check
        // rejects invalid props instead.
        expect(cliOutput.replace(/\\/g, '/')).toContain(
          'Type error: Page "app/invalid/page.tsx" has an invalid "default" export:'
        )
        expect(cliOutput).toContain(
          'Type "{ invalidProp: string; }" is not valid.'
        )
      }
    })
  })
})
