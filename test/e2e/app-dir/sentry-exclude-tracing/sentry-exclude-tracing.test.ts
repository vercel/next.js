import { nextTestSetup } from 'e2e-utils'
import type { Response } from 'playwright'

// The tracing exclusion is a production optimization.
// @force-gate prod
describe('Sentry excludeTracing', () => {
  const { next } = nextTestSetup({
    files: __dirname,
    dependencies: { '@sentry/nextjs': '11.21.0' },
  })
  let scripts: { path: string; source: string }[]

  beforeAll(async () => {
    const responses: Response[] = []
    const browser = await next.browser('/', {
      beforePageLoad(page) {
        page.on('response', (response) => {
          const path = new URL(response.url()).pathname
          if (path.includes('/_next/static/') && path.endsWith('.js')) {
            responses.push(response)
          }
        })
      },
    })

    await browser.waitForElementByCss('#sentry-ready')
    scripts = await Promise.all(
      responses.map(async (response) => ({
        path: new URL(response.url()).pathname,
        source: await response.text(),
      }))
    )
  })

  it('loads the deferred Sentry runtime', () => {
    expect(
      scripts.some(({ source }) => source.includes('NextRedirectErrorFilter'))
    ).toBe(true)
  })

  // Turbopack retains the unused tracing subtree in the deferred client JS.
  // @gate !turbopack
  it('omits browser tracing and web vitals when tracing is excluded', () => {
    const retained = scripts
      .filter(
        ({ source }) =>
          source.includes('BrowserTracing') ||
          source.includes('largest-contentful-paint')
      )
      .map(({ path }) => path)
    expect(retained).toEqual([])
  })
})
