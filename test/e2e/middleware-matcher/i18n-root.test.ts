import { nextTestSetup } from 'e2e-utils'
import { fetchViaHTTP } from 'next-test-utils'

// TODO(deploy-test-completion): Remove this suite from the deploy manifest.
// It was excluded as a known deploy failure without a documented root cause.
describe.each([
  { title: '' },
  { title: ' and trailingSlash', trailingSlash: true },
])('using a single matcher with i18n$title', ({ trailingSlash }) => {
  const { next } = nextTestSetup({
    files: {
      'pages/index.js': `
        export default function Page({ message }) {
          return <div>
            <p>{message}</p>
          </div>
        }
        export const getServerSideProps = ({ params, locale }) => ({
          props: { message: \`(\${locale}) Hello from /\` }
        })
      `,
      'pages/[...route].js': `
        export default function Page({ message }) {
          return <div>
            <p>catchall page</p>
            <p>{message}</p>
          </div>
        }
        export const getServerSideProps = ({ params, locale }) => ({
          props: { message: \`(\${locale}) Hello from /\` + params.route.join("/") }
        })
      `,
      'middleware.js': `
        import { NextResponse } from 'next/server'
        export const config = { matcher: '/' };
        export default (req) => {
          const res = NextResponse.next();
          res.headers.set('X-From-Middleware', 'true');
          return res;
        }
      `,
      'next.config.js': `
        module.exports = {
          ${trailingSlash ? 'trailingSlash: true,' : ''}
          i18n: {
            localeDetection: false,
            locales: ['es', 'en'],
            defaultLocale: 'en',
          }
        }
      `,
    },
    dependencies: {},
  })

  it(`adds the header for a matched path`, async () => {
    const res1 = await fetchViaHTTP(next.url, `/`)
    expect(await res1.text()).toContain(`(en) Hello from /`)
    expect(res1.headers.get('X-From-Middleware')).toBe('true')
    const res2 = await fetchViaHTTP(next.url, `/es`)
    expect(await res2.text()).toContain(`(es) Hello from /`)
    expect(res2.headers.get('X-From-Middleware')).toBe('true')
  })

  it('adds the header for a mathed root path with /index', async () => {
    const res1 = await fetchViaHTTP(next.url, `/index`)
    expect(await res1.text()).toContain(`(en) Hello from /`)
    expect(res1.headers.get('X-From-Middleware')).toBe('true')
    const res2 = await fetchViaHTTP(next.url, `/es/index`)
    expect(await res2.text()).toContain(`(es) Hello from /`)
    expect(res2.headers.get('X-From-Middleware')).toBe('true')
  })

  it(`adds the headers for a matched data path`, async () => {
    const res1 = await fetchViaHTTP(
      next.url,
      `/_next/data/${next.buildId}/en.json`,
      undefined,
      { headers: { 'x-nextjs-data': '1' } }
    )
    expect(await res1.json()).toMatchObject({
      pageProps: { message: `(en) Hello from /` },
    })
    expect(res1.headers.get('X-From-Middleware')).toBe('true')
    const res2 = await fetchViaHTTP(
      next.url,
      `/_next/data/${next.buildId}/es.json`,
      undefined
    )
    expect(await res2.json()).toMatchObject({
      pageProps: { message: `(es) Hello from /` },
    })
    expect(res2.headers.get('X-From-Middleware')).toBe('true')
  })

  it(`does not add the header for an unmatched path`, async () => {
    const response = await fetchViaHTTP(next.url, `/about/me`)
    expect(await response.text()).toContain('Hello from /about/me')
    expect(response.headers.get('X-From-Middleware')).toBeNull()
  })
})

describe.each([
  { title: '' },
  { title: ' and trailingSlash', trailingSlash: true },
])(
  'using a single matcher with i18n and basePath$title',
  ({ trailingSlash }) => {
    const { next } = nextTestSetup({
      files: {
        'pages/index.js': `
          export default function Page({ message }) {
            return <div>
              <p>root page</p>
              <p>{message}</p>
            </div>
          }
          export const getServerSideProps = ({ params, locale }) => ({
            props: { message: \`(\${locale}) Hello from /\` }
          })
        `,
        'pages/[...route].js': `
          export default function Page({ message }) {
            return <div>
              <p>catchall page</p>
              <p>{message}</p>
            </div>
          }
          export const getServerSideProps = ({ params, locale }) => ({
            props: { message: \`(\${locale}) Hello from /\` + params.route.join("/") }
          })
        `,
        'middleware.js': `
          import { NextResponse } from 'next/server'
          export const config = {
            matcher: [
              '/',
              '/with-locale',
              { source: '/es/without-locale', locale: false },
            ],
          };
          export default (req) => {
            const res = NextResponse.next();
            res.headers.set('X-From-Middleware', 'true');
            return res;
          }
        `,
        'next.config.js': `
          module.exports = {
            ${trailingSlash ? 'trailingSlash: true,' : ''}
            basePath: '/root',
            i18n: {
              localeDetection: false,
              locales: ['es', 'en'],
              defaultLocale: 'en',
            }
          }
        `,
      },
      dependencies: {},
    })

    it.each([
      { path: '/with-locale', locale: 'en', matched: true },
      { path: '/es/with-locale', locale: 'es', matched: true },
      { path: '/without-locale', locale: 'en', matched: false },
      { path: '/en/without-locale', locale: 'en', matched: false },
      { path: '/es/without-locale', locale: 'es', matched: true },
    ])(
      'respects matcher locale settings for $path with basePath',
      async ({ path, locale, matched }) => {
        const response = await fetchViaHTTP(next.url, `/root${path}`)
        expect(response.status).toBe(200)
        expect(await response.text()).toContain(
          `(${locale}) Hello from /${path.split('/').pop()}`
        )
        expect(response.headers.get('X-From-Middleware')).toBe(
          matched ? 'true' : null
        )
      }
    )

    it.each([
      { path: 'en/with-locale', locale: 'en', matched: true },
      { path: 'es/with-locale', locale: 'es', matched: true },
      { path: 'en/without-locale', locale: 'en', matched: false },
      { path: 'es/without-locale', locale: 'es', matched: true },
    ])(
      'respects matcher locale settings for the $path data route with basePath',
      async ({ path, locale, matched }) => {
        const response = await fetchViaHTTP(
          next.url,
          `/root/_next/data/${next.buildId}/${path}.json`,
          undefined,
          { headers: { 'x-nextjs-data': '1' } }
        )
        expect(response.status).toBe(200)
        expect(await response.json()).toMatchObject({
          pageProps: {
            message: `(${locale}) Hello from /${path.split('/').pop()}`,
          },
        })
        expect(response.headers.get('X-From-Middleware')).toBe(
          matched ? 'true' : null
        )
      }
    )

    it(`adds the header for a matched path`, async () => {
      const res1 = await fetchViaHTTP(next.url, `/root`)
      expect(await res1.text()).toContain(`(en) Hello from /`)
      expect(res1.headers.get('X-From-Middleware')).toBe('true')
      const res2 = await fetchViaHTTP(next.url, `/root/es`)
      expect(await res2.text()).toContain(`(es) Hello from /`)
      expect(res2.headers.get('X-From-Middleware')).toBe('true')
    })

    it('adds the header for a mathed root path with /index', async () => {
      const res1 = await fetchViaHTTP(next.url, `/root/index`)
      expect(await res1.text()).toContain(`(en) Hello from /`)
      expect(res1.headers.get('X-From-Middleware')).toBe('true')
      const res2 = await fetchViaHTTP(next.url, `/root/es/index`)
      expect(await res2.text()).toContain(`(es) Hello from /`)
      expect(res2.headers.get('X-From-Middleware')).toBe('true')
    })

    it(`adds the headers for a matched data path`, async () => {
      const res1 = await fetchViaHTTP(
        next.url,
        `/root/_next/data/${next.buildId}/en.json`,
        undefined,
        { headers: { 'x-nextjs-data': '1' } }
      )
      expect(await res1.json()).toMatchObject({
        pageProps: { message: `(en) Hello from /` },
      })
      expect(res1.headers.get('X-From-Middleware')).toBe('true')
      const res2 = await fetchViaHTTP(
        next.url,
        `/root/_next/data/${next.buildId}/es.json`,
        undefined,
        { headers: { 'x-nextjs-data': '1' } }
      )
      expect(await res2.json()).toMatchObject({
        pageProps: { message: `(es) Hello from /` },
      })
      expect(res2.headers.get('X-From-Middleware')).toBe('true')
    })

    it(`does not add the header for an unmatched path`, async () => {
      const response = await fetchViaHTTP(next.url, `/root/about/me`)
      expect(await response.text()).toContain('Hello from /about/me')
      expect(response.headers.get('X-From-Middleware')).toBeNull()
    })
  }
)
