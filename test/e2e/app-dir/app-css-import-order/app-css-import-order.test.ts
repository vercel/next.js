import { nextTestSetup } from 'e2e-utils'

describe('app-css-import-order', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  // The page imports client components whose paths sort between the paths of
  // its two global CSS files.
  it('should keep the import order of global CSS next to client components', async () => {
    const $ = await next.render$('/')
    const hrefs = $('link[rel="stylesheet"]')
      .toArray()
      .map((link) => $(link).attr('href')!)

    // Concatenate in document order, which is the order of the cascade.
    const css = (
      await Promise.all(
        hrefs.map(async (href) => (await next.fetch(href)).text())
      )
    ).join('\n')

    const base = css.indexOf('--order-base')
    const page = css.indexOf('--order-page')

    expect(base).toBeGreaterThan(-1)
    expect(page).toBeGreaterThan(-1)
    expect(page).toBeGreaterThan(base)
  })
})
