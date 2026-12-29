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
    it('should pass type checking with valid layout exports', async () => {
      await next.patchFile(
        'app/test/layout.tsx',
        `
        export default function TestLayout({
          children,
        }: {
          children: React.ReactNode
        }) {
          return <div>{children}</div>
        }

        export const metadata = { title: 'Test Layout' }
                `
      )

      const { exitCode } = await next.build()
      expect(exitCode).toBe(0)
    })

    it('should fail type checking with invalid layout exports', async () => {
      await next.patchFile(
        'app/invalid/layout.tsx',
        `
    // Invalid - doesn't return a React node
    export default function InvalidLayout() {
      return {randomKey: 'randomValue'}
    }
            `
      )

      const { exitCode, cliOutput } = await next.build()
      // clean up before assertion just in case it fails
      await next.deleteFile('app/invalid/layout.tsx')

      expect(exitCode).toBe(1)
      if (await gate('strictRouteTypes')) {
        expect(cliOutput).toMatch(
          /Type error: Type 'typeof import\(.*' does not satisfy the expected type 'LayoutConfig</
        )
      } else {
        expect(cliOutput).toMatch(
          /Type error: Type 'typeof import\(.*' does not satisfy the constraint 'LayoutConfig</
        )
      }
    })

    it('should pass type checking with valid API route exports', async () => {
      await next.patchFile(
        'pages/api/valid-api.ts',
        `
    import type { NextApiRequest, NextApiResponse } from 'next'

    export default function handler(
      req: NextApiRequest,
      res: NextApiResponse
    ) {
      res.status(200).json({ message: 'OK' })
    }

    export const config = {
      api: {
        bodyParser: true,
      },
    }
            `
      )

      const { exitCode } = await next.build()
      expect(exitCode).toBe(0)
    })

    it('should pass type checking when Pages API config sets supportsResponseStreaming or regions', async () => {
      await next.patchFile(
        'pages/api/streaming-api.ts',
        `
    import type { NextApiRequest, NextApiResponse } from 'next'

    export default function handler(
      req: NextApiRequest,
      res: NextApiResponse
    ) {
      res.status(200).json({ message: 'OK' })
    }

    export const config = {
      supportsResponseStreaming: true,
    }
            `
      )
      await next.patchFile(
        'pages/api/regions-api.ts',
        `
    import type { NextApiRequest, NextApiResponse } from 'next'

    export default function handler(
      req: NextApiRequest,
      res: NextApiResponse
    ) {
      res.status(200).json({ message: 'OK' })
    }

    export const config = {
      regions: ['iad1'],
      env: ['MY_ENV'],
      unstable_allowDynamic: ['**/node_modules/lib/**'],
    } as const
            `
      )
      await next.patchFile(
        'pages/api/single-glob-api.ts',
        `
    import type { NextApiRequest, NextApiResponse } from 'next'

    export default function handler(
      req: NextApiRequest,
      res: NextApiResponse
    ) {
      res.status(200).json({ message: 'OK' })
    }

    export const config = {
      runtime: 'nodejs',
      unstable_allowDynamic: '**/node_modules/lib/**',
    } as const
            `
      )

      const { exitCode } = await next.build()
      await next.deleteFile('pages/api/streaming-api.ts')
      await next.deleteFile('pages/api/regions-api.ts')
      await next.deleteFile('pages/api/single-glob-api.ts')
      expect(exitCode).toBe(0)
    })

    it('should skip colocated test and mock files in Pages Router validation', async () => {
      await next.patchFile(
        'pages/api/valid-api.test.ts',
        `
    export const testHelper = true
            `
      )
      await next.patchFile(
        'pages/api/__tests__/helper.ts',
        `
    export const nestedTestHelper = true
            `
      )

      const { exitCode } = await next.build()
      await next.deleteFile('pages/api/valid-api.test.ts')
      await next.deleteFile('pages/api/__tests__/helper.ts')
      expect(exitCode).toBe(0)
    })

    it('should still validate ordinary routes named test.ts or spec.ts', async () => {
      await next.patchFile(
        'pages/api/test.ts',
        `
    // Invalid - not a function
    export default { message: 'not a function' }
            `
      )

      const { exitCode, cliOutput } = await next.build()
      await next.deleteFile('pages/api/test.ts')

      expect(exitCode).toBe(1)
      if (await gate('strictRouteTypes')) {
        expect(cliOutput).toMatch(
          /Type error: Type 'typeof import\(.*' does not satisfy the expected type 'ApiRouteConfig'/
        )
      } else {
        expect(cliOutput).toMatch(
          /Type error: Type 'typeof import\(.*' does not satisfy the constraint 'ApiRouteConfig'/
        )
      }
    })

    it('should fail type checking with invalid API route exports', async () => {
      await next.patchFile(
        'pages/api/invalid-api.ts',
        `
    // Invalid - not a function
    export default { message: 'not a function' }
            `
      )

      const { exitCode, cliOutput } = await next.build()
      // clean up before assertion just in case it fails
      await next.deleteFile('pages/api/invalid-api.ts')

      expect(exitCode).toBe(1)
      if (await gate('strictRouteTypes')) {
        expect(cliOutput).toMatch(
          /Type error: Type 'typeof import\(.*' does not satisfy the expected type 'ApiRouteConfig'/
        )
      } else {
        expect(cliOutput).toMatch(
          /Type error: Type 'typeof import\(.*' does not satisfy the constraint 'ApiRouteConfig'/
        )
      }
    })
  })
})
