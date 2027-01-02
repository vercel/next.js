import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// A page imports global stylesheets g1-g4 and a `next/dynamic` component that imports g3 and
// g2 again, in the reverse order. The page already loads both before the component, so they
// must not affect how the page's own CSS is chunked or ordered.
describe('pages-css-async-availability', () => {
  const { next } = nextTestSetup({
    files: __dirname,
  })

  it('keeps the page cascade order after the dynamic component loads', async () => {
    const browser = await next.browser('/')
    await retry(async () => {
      expect(await browser.elementByCss('#panel').getComputedCss('color')).toBe(
        'rgb(5, 0, 0)'
      )
    })
    expect(
      await browser.elementByCss('#overridden-by-g2').getComputedCss('color')
    ).toBe('rgb(2, 0, 0)')
    expect(
      await browser.elementByCss('#overridden-by-g3').getComputedCss('color')
    ).toBe('rgb(3, 0, 0)')
    expect(
      await browser.elementByCss('#overridden-by-g4').getComputedCss('color')
    ).toBe('rgb(4, 0, 0)')
  })

  // Development chunks CSS differently.
  // @force-gate prod
  it("loads the page's own CSS as a single stylesheet", async () => {
    const $ = await next.render$('/')
    const hrefs = $('link[rel="stylesheet"]')
      .toArray()
      .map((link) => $(link).attr('href'))
    const stylesheets = await Promise.all(
      hrefs.map(async (href) => (await next.fetch(href)).text())
    )
    // The HTML also links the CSS of the dynamic component.
    expect(
      stylesheets.filter((css) => css.includes('#overridden-by-g'))
    ).toHaveLength(1)
    expect(stylesheets.filter((css) => css.includes('#panel'))).toHaveLength(1)
  })
})
