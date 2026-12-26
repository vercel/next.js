import { nextTestSetup } from 'e2e-utils'

describe('next check with nested catch-all routes', () => {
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
      'app/docs/[...path]/page.tsx': `
        export function generateStaticParams() {
          return [{ path: ['intro'] }]
        }

        export default async function Page({ params }) {
          const { path } = await params
          return <p>docs {path.join('/')}</p>
        }
      `,
      'app/[...slug]/page.tsx': `
        export function generateStaticParams() {
          return [{ slug: ['root'] }]
        }

        export default async function Page({ params }) {
          const { slug } = await params
          return <p>any {slug.join('/')}</p>
        }
      `,
    },
  })

  it('checks a catch-all route with a path of its own, not of a nested one', async () => {
    // The nested route's path is generated first, and the outer route
    // matches it too.
    await next.runCommand(['check', 'route', '/docs/[...path]', '--no-browser'])
    const result = await next.runCommand([
      'check',
      'route',
      '/[...slug]',
      '--no-browser',
      '--json',
    ])

    expect(JSON.parse(result.stdout).routes).toMatchObject([
      { route: '/[...slug]', path: '/root', status: 200 },
    ])
  })

  it('counts a path as a check of the route that serves it', async () => {
    const result = await next.runCommand([
      'check',
      'route',
      '/docs/intro',
      '--no-browser',
      '--json',
    ])

    expect(JSON.parse(result.stdout).notChecked).toEqual(['/', '/[...slug]'])
  })
})
