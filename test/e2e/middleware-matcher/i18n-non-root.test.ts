import { nextTestSetup, isNextStart } from 'e2e-utils'
import { fetchViaHTTP } from 'next-test-utils'
import { normalizeMiddlewareManifest } from './utils'

// TODO(deploy-test-completion): Remove this suite from the deploy manifest.
// It was excluded as a known deploy failure without a documented root cause.
describe.each([
  { title: '', includeES: true },
  { title: ' and trailingSlash', trailingSlash: true, includeES: true },
  { title: ' and a single locale', includeES: false },
  { title: ' and a single locale', trailingSlash: true, includeES: false },
])(
  'using a single matcher with i18n for a non-root route$title',
  ({ trailingSlash, includeES }) => {
    const { next } = nextTestSetup({
      files: {
        'pages/[...route].js': `
          export default function Page({ message }) {
            return <div>
              <p>catchall page</p>
              <p>{message}</p>
            </div>
          }

          export const getServerSideProps = ({ params, locale }) => ({
            props: {
              message: \`(\${locale}) Hello from /\${params.route.join("/")}\`
            }
          })
        `,
        'middleware.js': `
          import { NextResponse } from 'next/server'
          export const config = {
            matcher: '/middleware/works'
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
            i18n: {
              localeDetection: false,
              locales: ${includeES ? '["es", "en"]' : '["en"]'},
              defaultLocale: 'en',
            }
          }
        `,
      },
      dependencies: {},
    })

    if (isNextStart) {
      it('produces the expected middleware manifest', async () => {
        const manifest = JSON.parse(
          await next.readFile('.next/server/middleware-manifest.json')
        )

        if (!includeES && !trailingSlash) {
          expect(normalizeMiddlewareManifest(manifest.middleware['/'].matchers))
            .toMatchInlineSnapshot(`
           [
             {
               "originalSource": "/middleware/works",
               "regexp": "^(?:\\/(_next\\/data\\/[^/]{1,}))?(?:\\/((?!_next\\/)[^/.]{1,}))\\/middleware\\/works(\\.json|\\.rsc|\\.segments\\/.+\\.segment\\.rsc)?[\\/#\\?]?$",
             },
           ]
          `)
        } else if (!includeES && trailingSlash) {
          expect(normalizeMiddlewareManifest(manifest.middleware['/'].matchers))
            .toMatchInlineSnapshot(`
           [
             {
               "originalSource": "/middleware/works",
               "regexp": "^(?:\\/(_next\\/data\\/[^/]{1,}))?(?:\\/((?!_next\\/)[^/.]{1,}))\\/middleware\\/works(\\.json|\\.rsc|\\.segments\\/.+\\.segment\\.rsc)?[\\/#\\?]?$",
             },
           ]
          `)
        } else if (includeES && !trailingSlash) {
          expect(normalizeMiddlewareManifest(manifest.middleware['/'].matchers))
            .toMatchInlineSnapshot(`
           [
             {
               "originalSource": "/middleware/works",
               "regexp": "^(?:\\/(_next\\/data\\/[^/]{1,}))?(?:\\/((?!_next\\/)[^/.]{1,}))\\/middleware\\/works(\\.json|\\.rsc|\\.segments\\/.+\\.segment\\.rsc)?[\\/#\\?]?$",
             },
           ]
          `)
        } else if (includeES && trailingSlash) {
          expect(normalizeMiddlewareManifest(manifest.middleware['/'].matchers))
            .toMatchInlineSnapshot(`
           [
             {
               "originalSource": "/middleware/works",
               "regexp": "^(?:\\/(_next\\/data\\/[^/]{1,}))?(?:\\/((?!_next\\/)[^/.]{1,}))\\/middleware\\/works(\\.json|\\.rsc|\\.segments\\/.+\\.segment\\.rsc)?[\\/#\\?]?$",
             },
           ]
          `)
        }
      })
    }

    it('adds the header for matched paths', async () => {
      const res1 = await fetchViaHTTP(next.url, '/middleware/works')
      expect(await res1.text()).toContain(`(en) Hello from /middleware/works`)
      expect(res1.headers.get('X-From-Middleware')).toBe('true')

      if (includeES) {
        const res2 = await fetchViaHTTP(next.url, '/es/middleware/works')
        expect(await res2.text()).toContain(`(es) Hello from /middleware/works`)
        expect(res2.headers.get('X-From-Middleware')).toBe('true')
      }
    })

    it('adds the header for matched data paths, including the default locale without a prefix', async () => {
      const res1 = await fetchViaHTTP(
        next.url,
        `/_next/data/${next.buildId}/en/middleware/works.json`,
        undefined,
        { headers: { 'x-nextjs-data': '1' } }
      )
      expect(await res1.json()).toMatchObject({
        pageProps: {
          message: '(en) Hello from /middleware/works',
        },
      })
      expect(res1.headers.get('X-From-Middleware')).toBe('true')

      if (includeES) {
        const res2 = await fetchViaHTTP(
          next.url,
          `/_next/data/${next.buildId}/es/middleware/works.json`
        )
        expect(await res2.json()).toMatchObject({
          pageProps: {
            message: '(es) Hello from /middleware/works',
          },
        })
        expect(res2.headers.get('X-From-Middleware')).toBe('true')
      }

      const res3 = await fetchViaHTTP(
        next.url,
        `/_next/data/${next.buildId}/middleware/works.json`
      )
      expect(await res3.json()).toMatchObject({
        pageProps: {
          message: '(en) Hello from /middleware/works',
        },
      })
      expect(res3.headers.get('X-From-Middleware')).toBe('true')
    })

    it('does not add the header for an unmatched path', async () => {
      const response = await fetchViaHTTP(next.url, '/about/me')
      expect(await response.text()).toContain('(en) Hello from /about/me')
      expect(response.headers.get('X-From-Middleware')).toBeNull()
    })
  }
)
