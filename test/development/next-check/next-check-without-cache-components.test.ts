import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

describe('next experimental-check without Cache Components', () => {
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
      'app/sometimes-throws/page.tsx': `
        export default async function Page({ searchParams }) {
          const { fail } = await searchParams
          if (fail) throw new Error('This page failed')
          return <p>fine</p>
        }
      `,
      'app/search/page.tsx': `
        export default async function Page({ searchParams }) {
          const { q } = await searchParams
          return <p>search {q}</p>
        }
      `,
      'app/no-store/page.tsx': `
        export default async function Page() {
          const res = await fetch('https://next-data-api-endpoint.vercel.app/api/random', { cache: 'no-store' })
          return <p>no-store {res.status}</p>
        }
      `,
      'app/revalidate-zero/page.tsx': `
        export const revalidate = 0

        export default function Page() {
          return <p>revalidate 0</p>
        }
      `,
      'app/uncached-by-default/page.tsx': `
        export default async function Page() {
          const res = await fetch('https://next-data-api-endpoint.vercel.app/api/random')
          return <p>default {res.status}</p>
        }
      `,
      'app/forced/page.tsx': `
        export const dynamic = 'force-dynamic'

        export default function Page() {
          return <p>forced</p>
        }
      `,
      'app/blog/[slug]/page.tsx': `
        import { notFound } from 'next/navigation'

        export default async function Page({ params }) {
          const { slug } = await params
          // A post that does not exist is this route's own 404.
          if (slug === 'missing') notFound()
          return <p>post {slug}</p>
        }
      `,
      'app/product/[id]/page.tsx': `
        export function generateStaticParams() {
          return [{ id: '1' }]
        }

        export default async function Page({ params }) {
          const { id } = await params
          return <p>product {id}</p>
        }
      `,
    },
    nextConfig: {
      async rewrites() {
        return [{ source: '/post/:slug', destination: '/blog/:slug' }]
      },
    },
  })

  beforeAll(async () => {
    // The dev server writes its lockfile, which next experimental-check finds it by, once
    // it has handled a request.
    await next.fetch('/')
    await retry(async () => {
      expect(await next.hasFile('.next/dev/lock')).toBe(true)
    })
  })

  it('says whether each page rendered as static or dynamic', async () => {
    const result = await next.runCommand([
      'experimental-check',
      'rendering',
      '/',
      '/dynamic',
      '/search',
      '/no-store',
      '/forced',
      '/revalidate-zero',
      '/uncached-by-default',
      '/blog/hello',
      '/product/1',
      '--json',
    ])

    expect(result.code).toBe(0)
    expect(JSON.parse(result.stdout).routes).toMatchObject([
      { route: '/', rendering: 'static' },
      { route: '/dynamic', rendering: 'dynamic' },
      // Reading a search param, an uncached fetch, `force-dynamic` and a
      // dynamic segment without `generateStaticParams` are all dynamic in a
      // build.
      { route: '/search', rendering: 'dynamic' },
      { route: '/no-store', rendering: 'dynamic' },
      { route: '/forced', rendering: 'dynamic' },
      { route: '/revalidate-zero', rendering: 'dynamic' },
      // A fetch with no cache option is not cached, and does not make the
      // page dynamic.
      { route: '/uncached-by-default', rendering: 'static' },
      { route: '/blog/hello', rendering: 'dynamic' },
      { route: '/product/1', rendering: 'static' },
    ])
  })

  it('does not keep the rendering of a page that now fails', async () => {
    const before = await next.runCommand([
      'experimental-check',
      'rendering',
      '/sometimes-throws',
      '--json',
    ])
    expect(JSON.parse(before.stdout).routes[0].rendering).toBe('dynamic')

    const after = await next.runCommand([
      'experimental-check',
      'rendering',
      '/sometimes-throws?fail=1',
      '--json',
    ])
    expect(JSON.parse(after.stdout).routes[0]).toMatchObject({ status: 500 })
    expect(JSON.parse(after.stdout).routes[0].rendering).toBeUndefined()
  })

  it('does not call a rewritten path absent when the route it renders answers 404', async () => {
    const check = async (pathname: string) => {
      const result = await next.runCommand([
        'experimental-check',
        'errors',
        pathname,
        '--json',
      ])
      const output = result.cliOutput
      return {
        code: result.code,
        route: JSON.parse(output.slice(output.indexOf('{'))).routes[0],
      }
    }
    const direct = await check('/blog/missing')
    const rewritten = await check('/post/missing')

    expect(direct.route).toMatchObject({ status: 404, errors: [] })
    expect(rewritten.route).toMatchObject({
      status: 404,
      errors: [],
      servedBy: '/blog/[slug]',
    })
    expect(rewritten.code).toBe(direct.code)
  })
})
