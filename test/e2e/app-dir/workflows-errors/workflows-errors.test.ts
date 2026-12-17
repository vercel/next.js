import { nextTestSetup } from 'e2e-utils'

// `experimental.workflows` is Turbopack-only; build-error checks only run in start mode.
const isTurbopack = Boolean(process.env.IS_TURBOPACK_TEST)

;(isTurbopack ? describe : describe.skip)(
  'experimental.workflows build validation',
  () => {
    const { next, isNextStart, skipped } = nextTestSetup({
      files: {
        'next.config.ts': `
          import type { NextConfig } from 'next'
          const nextConfig: NextConfig = {
            experimental: { workflows: true },
          }
          export default nextConfig
        `,
        'app/layout.tsx': `
          export default function RootLayout({ children }: { children: React.ReactNode }) {
            return <html><body>{children}</body></html>
          }
        `,
        'app/page.tsx': `
          export default function Page() { return <main>ok</main> }
        `,
        'workflows/bad-workflow.ts': `
          import { readFileSync } from 'node:fs'
          export async function badWorkflow() {
            'use workflow'
            return readFileSync('/etc/hosts', 'utf8')
          }
        `,
        'app/api/bad/route.ts': `
          import { NextResponse } from 'next/server'
          import { start } from 'workflow/api'
          import { badWorkflow } from '../../../workflows/bad-workflow'
          export async function POST() {
            const run = await start(badWorkflow, [])
            return NextResponse.json({ runId: run.runId })
          }
        `,
      },
      dependencies: {
        workflow: '5.10.1',
      },
      skipStart: true,
      // Negative build-time error check calls `next.build()` directly.
      skipDeployment: true,
    })

    if (skipped) {
      return
    }

    ;(isNextStart ? it : it.skip)(
      'fails next build when a "use workflow" function imports a Node.js built-in',
      async () => {
        const result = await next.build()
        expect(result.exitCode).not.toBe(0)
        expect(result.cliOutput).toContain(
          'Node.js module "node:fs" cannot be used inside a "use workflow" function'
        )
      }
    )
  }
)
