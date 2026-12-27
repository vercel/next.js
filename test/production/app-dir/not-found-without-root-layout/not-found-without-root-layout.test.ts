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

    describe('with app/global-not-found present', () => {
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
          'app/not-found.tsx': `
            export default function NotFound() {
              return <p>custom not found</p>
            }
          `,
          'app/global-not-found.tsx': `
            export default function GlobalNotFound() {
              return (
                <html lang="en" data-global-not-found="true">
                  <body>
                    <h1>custom global not found</h1>
                  </body>
                </html>
              )
            }
          `,
        },
        skipStart: true,
      })

      it('does not warn and activates global-not-found without experimental.globalNotFound', async () => {
        const { exitCode, cliOutput } = await next.build()
        expect(exitCode).toBe(0)
        expect(stripAnsi(cliOutput)).not.toContain('without a root layout')

        await next.start()
        try {
          const res = await next.fetch('/does/not/exist')
          expect(res.status).toBe(404)
          const html = await res.text()
          expect(html).toContain('data-global-not-found="true"')
          expect(html).toContain('custom global not found')
        } finally {
          await next.stop()
        }
      })
    })
  }
)
