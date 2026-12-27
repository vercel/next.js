import fs from 'fs/promises'
import path from 'path'
import { nextTestSetup } from 'e2e-utils'
import stripAnsi from 'strip-ansi'

// Warning is emitted by Turbopack app structure analysis
;(process.env.IS_TURBOPACK_TEST ? describe : describe.skip)(
  'not-found-without-root-layout',
  () => {
    describe('default', () => {
      const { next } = nextTestSetup({
        files: __dirname,
        skipStart: true,
      })

      it('warns during build when root app/not-found exists without a root app/layout', async () => {
        const { exitCode, cliOutput } = await next.build()
        expect(exitCode).toBe(0)
        const output = stripAnsi(cliOutput)
        expect(output).toContain('without a root layout')
        expect(output).toContain('app/global-not-found.tsx')
      })
    })

    describe('with compound pageExtensions', () => {
      const { next } = nextTestSetup({
        files: {
          'next.config.js': `module.exports = { pageExtensions: ['page.js', 'page.jsx'] }`,
          'app/[lang]/layout.page.js': `
            export default function Layout({ children }) {
              return <html lang="en"><body>{children}</body></html>
            }
          `,
          'app/[lang]/page.page.js': `
            export function generateStaticParams() {
              return [{ lang: 'en' }]
            }

            export default function Page() {
              return <div>Hello</div>
            }
          `,
          'app/not-found.page.js': `
            export default function NotFound() {
              return <div>Not Found</div>
            }
          `,
        },
        skipStart: true,
      })

      it('preserves compound pageExtensions in the suggested global-not-found filename', async () => {
        const { exitCode, cliOutput } = await next.build()
        expect(exitCode).toBe(0)
        const output = stripAnsi(cliOutput)
        expect(output).toContain('without a root layout')
        expect(output).toContain('app/global-not-found.page.js')
      })
    })

    describe('with symlinked app/not-found', () => {
      const { next } = nextTestSetup({
        files: {
          'next.config.js': `module.exports = {}`,
          'app/[lang]/layout.tsx': `
            import { ReactNode } from 'react'

            export async function generateStaticParams() {
              return [{ lang: 'en' }]
            }

            export default async function LangLayout({
              children,
              params,
            }: {
              children: ReactNode
              params: Promise<{ lang: string }>
            }) {
              const { lang } = await params
              return (
                <html lang={lang}>
                  <body>{children}</body>
                </html>
              )
            }
          `,
          'app/[lang]/page.tsx': `
            export default function Page() {
              return <p>hello world</p>
            }
          `,
          'shared/404.tsx': `
            export default function NotFound() {
              return <p>symlinked not found</p>
            }
          `,
        },
        skipStart: true,
      })

      it('preserves the convention filename and suffix when app/not-found is a symlink', async () => {
        await fs.symlink(
          path.join('..', 'shared', '404.tsx'),
          path.join(next.testDir, 'app', 'not-found.tsx')
        )
        const { exitCode, cliOutput } = await next.build()
        expect(exitCode).toBe(0)
        const output = stripAnsi(cliOutput)
        expect(output).toContain(
          'Detected app/not-found.tsx without a root layout'
        )
        expect(output).toContain('app/global-not-found.tsx')
      })
    })
  }
)
