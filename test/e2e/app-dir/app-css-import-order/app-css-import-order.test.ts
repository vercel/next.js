import { nextTestSetup } from 'e2e-utils'

describe('app-css-import-order', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  // Returns the CSS of a page in document order, which is the order of the
  // cascade.
  async function getCss(pathname: string) {
    const $ = await next.render$(pathname)
    const hrefs = $('link[rel="stylesheet"]')
      .toArray()
      .map((link) => $(link).attr('href')!)

    const css = await Promise.all(
      hrefs.map(async (href) => (await next.fetch(href)).text())
    )
    return css.join('\n')
  }

  function expectOrder(css: string, first: string, second: string) {
    expect(css).toContain(first)
    expect(css).toContain(second)
    expect(css.indexOf(second)).toBeGreaterThan(css.indexOf(first))
  }

  // The page imports client components whose paths sort between the paths of
  // its two global CSS files.
  it('should keep the import order of global CSS next to client components', async () => {
    const css = await getCss('/')
    expectOrder(css, '--order-base', '--order-page')
  })

  // The layout and the template import the same CSS file, and the layout
  // overrides it.
  it('should load CSS shared by a layout and its template with the layout', async () => {
    const css = await getCss('/template-order')
    expectOrder(css, '--order-shared', '--order-layout')
    expectOrder(css, '--order-layout', '--order-template')
  })
})
