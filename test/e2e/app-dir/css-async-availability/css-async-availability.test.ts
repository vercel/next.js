import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// A client component imports global CSS, a CSS Module and a `next/dynamic` component that imports
// some of these files again, in the reverse order. The page already loads them before the dynamic
// component, so they must not affect how the page's own CSS is chunked or ordered.
describe('css-async-availability', () => {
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
      await browser.elementByCss('#overridden-by-g1').getComputedCss('color')
    ).toBe('rgb(1, 0, 0)')
    expect(
      await browser
        .elementByCss('#overridden-by-module')
        .getComputedCss('color')
    ).toBe('rgb(2, 0, 0)')
    expect(
      await browser.elementByCss('#overridden-by-g2').getComputedCss('color')
    ).toBe('rgb(3, 0, 0)')
  })

  // Development chunks CSS differently.
  // @force-gate prod
  it("loads the page's own CSS as a single stylesheet", async () => {
    const $ = await next.render$('/')
    const hrefs = new Set(
      $('link[rel="stylesheet"]')
        .toArray()
        .map((link) => $(link).attr('href'))
    )
    const stylesheets = await Promise.all(
      [...hrefs].map(async (href) => (await next.fetch(href)).text())
    )
    // The HTML also links the CSS of the layout and of the dynamic component.
    expect(
      stylesheets.filter((css) => /--(g1|module|g2):/.test(css))
    ).toHaveLength(1)
    expect(stylesheets.filter((css) => css.includes('#panel'))).toHaveLength(1)
  })
})
