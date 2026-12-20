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
    it('should pass type checking with valid route handler exports', async () => {
      await next.patchFile(
        'app/valid/route.ts',
        `
    export async function GET() {
      return new Response('OK')
    }

    export async function POST(request: Request) {
      return new Response('Created', { status: 201 })
    }

    export const dynamic = 'force-dynamic'
            `
      )

      await next.patchFile(
        'app/valid-2/route.ts',
        `
    import type { NextRequest } from 'next/server'

    export async function GET() {
      return new Response('OK')
    }

    export async function POST(request: NextRequest) {
      return new Response('Created', { status: 201 })
    }

    export const dynamic = 'force-dynamic'
            `
      )

      const { exitCode } = await next.build()
      expect(exitCode).toBe(0)
    })

    it('should fail type checking with invalid route handler return type', async () => {
      await next.patchFile(
        'app/invalid/route.ts',
        `
    // Invalid signature - missing Response return type
    export function GET() {
      return 'not a response'
    }
            `
      )

      const { exitCode, cliOutput } = await next.build()
      // clean up before assertion just in case it fails
      await next.deleteFile('app/invalid/route.ts')

      expect(exitCode).toBe(1)
      if (await gate('strictRouteTypes')) {
        expect(cliOutput).toMatch(
          /Type error: Type 'typeof import\(.*' does not satisfy the expected type 'RouteHandlerConfig</
        )
      } else {
        expect(cliOutput).toMatch(
          /Type error: Type 'typeof import\(.*' does not satisfy the constraint 'RouteHandlerConfig</
        )
      }
    })

    it('should fail type checking with invalid route handler params', async () => {
      await next.patchFile(
        'app/invalid-2/route.ts',
        `
    // not a valid type for request
    export async function POST(request: number) {
      return new Response('Created', { status: 201 })
    }
            `
      )

      const { exitCode, cliOutput } = await next.build()
      // clean up before assertion just in case it fails
      await next.deleteFile('app/invalid-2/route.ts')

      expect(exitCode).toBe(1)
      if (await gate('strictRouteTypes')) {
        expect(cliOutput).toMatch(
          /Type error: Type 'typeof import\(.*' does not satisfy the expected type 'RouteHandlerConfig</
        )
      } else {
        expect(cliOutput).toMatch(
          /Type error: Type 'typeof import\(.*' does not satisfy the constraint 'RouteHandlerConfig</
        )
      }
    })
  })
})
