import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe('next check without Cache Components', () => {
  const { next } = nextTestSetup({
    files: {
      'app/layout.tsx': `
        export default function Layout({ children }) {
          return <html><body>{children}</body></html>
        }
      `,
      'app/page.tsx': `
        export default function Page() {
          return <p>home</p>
        }
      `,
      'app/dynamic/page.tsx': `
        import { cookies } from 'next/headers'

        export default async function Page() {
          await cookies()
          return <p>dynamic</p>
        }
      `,
    },
  })

  beforeAll(async () => {
    // The dev server writes its lockfile, which next check finds it by, once
    // it has handled a request.
    await next.fetch('/')
    await retry(async () => {
      expect(await next.hasFile('.next/dev/lock')).toBe(true)
    })
  })

  it('says whether each page rendered as static or dynamic', async () => {
    const result = await next.runCommand([
      'check',
      '/',
      '/dynamic',
      '--no-browser',
    ])

    expect(result.code).toBe(0)
    expect(result.cliOutput).toMatch(/✓ \/ {2}200 {2}○ Static/)
    expect(result.cliOutput).toMatch(/✓ \/dynamic {2}200 {2}ƒ Dynamic/)
  })
})
