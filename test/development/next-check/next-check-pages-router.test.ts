import { nextTestSetup } from 'e2e-utils'

describe('next check with the Pages Router', () => {
  const { next } = nextTestSetup({
    files: {
      'next.config.js': `
        module.exports = {
          trailingSlash: true,
          i18n: { locales: ['en', 'fr'], defaultLocale: 'en' },
          async rewrites() {
            return [
              { source: '/alias/:id', destination: '/item/:id' },
              {
                source: '/preview/:id',
                destination: '/item/:id',
                has: [{ type: 'header', key: 'x-preview', value: 'yes' }],
              },
              {
                source: '/by-query',
                destination: '/item/:id',
                has: [{ type: 'query', key: 'id' }],
              },
              {
                source: '/as-html/:id',
                destination: '/item/:id',
                has: [{ type: 'header', key: 'accept', value: 'text/html' }],
              },
            ]
          },
        }
      `,
      'pages/index.js': `
        import { useEffect } from 'react'

        export default function Page() {
          useEffect(() => {
            console.warn('Opened with ' + window.location.hash)
          }, [])
          return <p>home</p>
        }
      `,
      'pages/blog/[slug].js': `
        export function getStaticPaths() {
          return {
            paths: [
              { params: { slug: 'hello' }, locale: 'en' },
              { params: { slug: 'bonjour' }, locale: 'fr' },
            ],
            fallback: false,
          }
        }

        export function getStaticProps({ params }) {
          return { props: { slug: params.slug } }
        }

        export default function Page({ slug }) {
          return <p>post {slug}</p>
        }
      `,
      'pages/item/[id].js': `
        export function getServerSideProps({ params }) {
          return params.id === 'gone'
            ? { notFound: true }
            : { props: { id: params.id } }
        }

        export default function Page({ id }) {
          return <p>item {id}</p>
        }
      `,
    },
  })

  it('checks a route with a path of its getStaticPaths in an app with locales', async () => {
    const result = await next.runCommand([
      'check',
      'route',
      '/blog/[slug]',
      '--no-browser',
      '--json',
    ])

    expect(JSON.parse(result.stdout).routes).toMatchObject([
      // The default locale's path has no prefix. `trailingSlash` adds the slash.
      { route: '/blog/[slug]', path: '/blog/hello/', status: 200 },
    ])
  })

  it('names getStaticPaths for a route that has no path, and does not count it as checked', async () => {
    const result = await next.runCommand([
      'check',
      'route',
      '/item/[id]',
      '--no-browser',
      '--json',
    ])

    const json = JSON.parse(result.stdout)
    expect(json.routes[0].skipped).toContain('no getStaticPaths paths')
    expect(json.notChecked).toContain('/item/[id]')
  })

  it("takes a rewritten path's 404 as the answer of the route it was sent to", async () => {
    const result = await next.runCommand([
      'check',
      'route',
      '/alias/gone',
      '--no-browser',
      '--json',
    ])

    expect(JSON.parse(result.stdout).routes).toMatchObject([
      { route: '/alias/gone', status: 404, errors: [] },
    ])
  })

  it('names the route a rewritten path was served by, and counts it as checked', async () => {
    const result = await next.runCommand([
      'check',
      'route',
      '/alias/1',
      '--no-browser',
      '--json',
    ])

    const json = JSON.parse(result.stdout)
    expect(json.routes).toMatchObject([
      { route: '/alias/1', status: 200, servedBy: '/item/[id]' },
    ])
    expect(json.notChecked).not.toContain('/item/[id]')
  })

  it('follows a rewrite whose condition holds for the request a check makes', async () => {
    const result = await next.runCommand([
      'check',
      'route',
      '/by-query?id=gone',
      '/by-query?id=1',
      '/as-html/gone',
      '--no-browser',
      '--json',
    ])

    expect(JSON.parse(result.stdout).routes).toMatchObject([
      { route: '/by-query?id=gone', status: 404, errors: [] },
      { route: '/by-query?id=1', status: 200, servedBy: '/item/[id]' },
      { route: '/as-html/gone', status: 404, errors: [] },
    ])
  })

  it('does not take a rewrite whose condition a check does not meet', async () => {
    const result = await next.runCommand([
      'check',
      'route',
      '/preview/gone',
      '--no-browser',
      '--json',
    ])

    expect(JSON.parse(result.stdout).routes[0].errors).toMatchObject([
      { message: 'The app has no page at this path.' },
    ])
  })

  it('takes a path with a locale as a path of its route', async () => {
    const result = await next.runCommand([
      'check',
      'route',
      '/fr/item/gone',
      '/fr/item/1',
      '--no-browser',
      '--json',
    ])

    const json = JSON.parse(result.stdout)
    expect(json.routes).toMatchObject([
      { route: '/fr/item/gone', status: 404, errors: [] },
      { route: '/fr/item/1', status: 200, errors: [] },
    ])
    expect(json.notChecked).not.toContain('/item/[id]')
  })

  it('keeps the fragment of a path that redirects to its final slash', async () => {
    const result = await next.runCommand([
      'check',
      'route',
      '/#reviews',
      '--json',
    ])

    expect(JSON.parse(result.stdout).routes[0].warnings).toEqual([
      'Opened with #reviews',
    ])
  })
})
