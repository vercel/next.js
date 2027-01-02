import { nextTestSetup } from 'e2e-utils'
import type { Response } from 'playwright'

// Unused import elimination is a production optimization.
// @force-gate prod
describe('tree shaking a local export list', () => {
  const { next } = nextTestSetup({ files: __dirname })
  let routeName: string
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

    routeName = await browser.elementById('route-name').text()
    scripts = await Promise.all(
      responses.map(async (response) => ({
        path: new URL(response.url()).pathname,
        source: await response.text(),
      }))
    )
  })

  it('renders the used route helper and loads browser scripts', () => {
    expect(routeName).toBe('products')
    expect(scripts.length).toBeGreaterThan(0)
  })

  // Turbopack keeps the import used only by the unused trailing export.
  // @gate !turbopack
  it('omits the dependency of the unused export from browser scripts', () => {
    const retained = scripts
      .filter(({ source }) => source.includes('UNUSED_ROUTE_SDK_TRACE_MARKER'))
      .map(({ path }) => path)
    expect(retained).toEqual([])
  })
})
