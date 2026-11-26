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

describe('using a regex group matcher with i18n and trailingSlash', () => {
  const { next } = nextTestSetup({
    files: {
      'pages/index.js': `
        export default function Page({ message }) {
          return <p>{message}</p>
        }
        export const getServerSideProps = ({ locale }) => ({
          props: { message: \`(\${locale}) Hello from /\` }
        })
      `,
      'pages/about.js': `
        export default function Page({ message }) {
          return <p>{message}</p>
        }
        export const getServerSideProps = ({ locale }) => ({
          props: { message: \`(\${locale}) Hello from /about\` }
        })
      `,
      'middleware.js': `
        import { NextResponse } from 'next/server'
        export const config = { matcher: '/(.*)' };
        export default (req) => {
          const res = NextResponse.next();
          res.headers.set('X-From-Middleware', 'true');
          return res;
        }
      `,
      'next.config.js': `
        module.exports = {
          trailingSlash: true,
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
    { path: '/', locale: 'en' },
    { path: '/en/', locale: 'en' },
    { path: '/es/', locale: 'es' },
  ])('renders the locale root $path', async ({ path, locale }) => {
    const res = await fetchViaHTTP(next.url, path, undefined, {
      redirect: 'manual',
    })
    expect(res.status).toBe(200)
    expect(await res.text()).toContain(`(${locale}) Hello from /`)
    expect(res.headers.get('X-From-Middleware')).toBe('true')
  })

  it('renders a nested path', async () => {
    const res = await fetchViaHTTP(next.url, '/es/about/', undefined, {
      redirect: 'manual',
    })
    expect(res.status).toBe(200)
    expect(await res.text()).toContain('(es) Hello from /about')
    expect(res.headers.get('X-From-Middleware')).toBe('true')
  })
})

describe('using a non-ASCII matcher with i18n and trailingSlash', () => {
  const { next } = nextTestSetup({
    files: {
      'pages/[...route].js': `
        export default function Page({ message }) {
          return <p>{message}</p>
        }
        export const getServerSideProps = ({ params, locale }) => ({
          props: { message: \`(\${locale}) Hello from /\` + params.route.join("/") }
        })
      `,
      'middleware.js': `
        import { NextResponse } from 'next/server'
        export const config = { matcher: '/ä/(.*)' };
        export default (req) => {
          const res = NextResponse.next();
          res.headers.set('X-From-Middleware', 'true');
          return res;
        }
      `,
      'next.config.js': `
        module.exports = {
          trailingSlash: true,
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

  it.each(['en', 'es'])(
    'renders an encoded path that only matches decoded (%s)',
    async (locale) => {
      const res = await fetchViaHTTP(
        next.url,
        `/${locale}/%C3%A4/`,
        undefined,
        { redirect: 'manual' }
      )
      expect(res.status).toBe(200)
      expect(await res.text()).toContain(`(${locale}) Hello from /`)
      expect(res.headers.get('X-From-Middleware')).toBe('true')
    }
  )
})
