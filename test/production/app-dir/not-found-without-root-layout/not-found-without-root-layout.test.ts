import { nextTestSetup } from 'e2e-utils'

describe('not-found-without-root-layout', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    skipStart: true,
  })

  it('warns during build when root app/not-found exists without a root app/layout', async () => {
    const { exitCode, cliOutput } = await next.build()
    expect(exitCode).toBe(0)
    expect(cliOutput).toContain('without a root layout')
    expect(cliOutput).toContain('global-not-found.tsx')
  })
})

describe('not-found-without-root-layout with compound pageExtensions', () => {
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
    expect(cliOutput).toContain('without a root layout')
    expect(cliOutput).toContain('global-not-found.page.js')
  })
})
