import { nextTestSetup } from 'e2e-utils'

// `/_app` imports global stylesheets and CSS modules, and the pages import some of the same CSS
// modules. `/_app` is always loaded before a page, so the pages must not affect how the CSS of
// `/_app` is chunked or ordered.
describe('pages-css-app-availability', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  async function getStylesheets(path: string): Promise<string[]> {
    const $ = await next.render$(path)
    const hrefs = $('link[rel="stylesheet"]')
      .toArray()
      .map((link) => $(link).attr('href'))
    return Promise.all(
      hrefs.map(async (href) => (await next.fetch(href)).text())
    )
  }

  it.each(['/', '/reversed'])(
    'keeps the cascade order of /_app on %s',
    async (path) => {
      const browser = await next.browser(path)
      const color = (selector: string) =>
        browser.elementByCss(selector).getComputedCss('color')

      expect(await color('#title')).toBe('rgb(3, 0, 0)')
      expect(await color('#app-header')).toBe('rgb(2, 0, 0)')
      expect(await color('#app-button')).toBe('rgb(5, 0, 0)')
    }
  )

  it('lets the CSS of a page override the CSS of /_app', async () => {
    const browser = await next.browser('/')
    expect(
      await browser.elementByCss('#page-button').getComputedCss('color')
    ).toBe('rgb(6, 0, 0)')
  })

  // Development and webpack chunk CSS differently.
  // @force-gate prod && turbopack
  it('loads the CSS of /_app as a single stylesheet', async () => {
    const index = await getStylesheets('/')
    expect(index.filter((css) => css.includes('--app-css'))).toHaveLength(1)
    expect(index.filter((css) => css.includes('--page-css'))).toHaveLength(1)

    // This page has no CSS that `/_app` doesn't already load.
    expect(await getStylesheets('/reversed')).toHaveLength(1)
  })
})
