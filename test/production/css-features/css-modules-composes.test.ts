/* eslint-env jest */

import { nextTestSetup } from 'e2e-utils'
import { join } from 'path'

describe('CSS Module Composes Usage (Basic)', () => {
  const { next, isTurbopack } = nextTestSetup({
    files: join(__dirname, 'fixtures', 'composes-basic'),
  })

  it(`should've emitted a single CSS file`, async () => {
    const $ = await next.render$('/')

    const cssSheet = $('link[rel="stylesheet"]')
    expect(cssSheet.length).toBe(1)
    const stylesheet = cssSheet.attr('href')!

    const cssContent = await next.fetch(stylesheet).then((res) => res.text())

    if (isTurbopack) {
      expect(
        cssContent.replace(/\/\*.*?\*\//g, '').trim()
      ).toMatchInlineSnapshot(
        `".KWKY6G_className{color:#ff0;background:red}.KWKY6G_subClass{background:#00f;}"`
      )
    } else {
      expect(
        cssContent.replace(/\/\*.*?\*\//g, '').trim()
      ).toMatchInlineSnapshot(
        `".index_className__jjcZ1{background:red;color:yellow}.index_subClass__eDzaW{background:blue}"`
      )
    }
  })
})
;(process.env.IS_TURBOPACK_TEST ? describe.skip : describe)(
  'CSS Module Composes Usage (External)',
  () => {
    const { next } = nextTestSetup({
      files: join(__dirname, 'fixtures', 'composes-external'),
    })

    it(`should've emitted a single CSS file`, async () => {
      const $ = await next.render$('/')

      const cssSheet = $('link[rel="stylesheet"]')
      expect(cssSheet.length).toBe(1)
      const stylesheet = cssSheet.attr('href')!

      const cssContent = await next.fetch(stylesheet).then((res) => res.text())

      expect(
        cssContent.replace(/\/\*.*?\*\//g, '').trim()
      ).toMatchInlineSnapshot(
        `".other_className__eZV4M{background:red;color:yellow}.index_subClass__eDzaW{background:blue}"`
      )
    })
  }
)

describe('cssmodules-pure-no-check usage', () => {
  const { next } = nextTestSetup({
    files: join(__dirname, 'fixtures', 'cssmodules-pure-no-check'),
  })

  it('should apply styles correctly', async () => {
    const browser = await next.browser('/')

    const elementWithGlobalStyles = await browser
      .elementByCss('#my-div')
      .getComputedCss('font-weight')

    expect(elementWithGlobalStyles).toBe('700')
  })

  it(`should've emitted a CSS file`, async () => {
    const $ = await next.render$('/')

    const cssSheet = $('link[rel="stylesheet"]')
    expect(cssSheet.length).toBe(1)
    const stylesheet = cssSheet[0].attribs['href']

    const cssContent = await next.fetch(stylesheet).then((res) => res.text())

    const cssCode = cssContent.replace(/\/\*.*?\*\//g, '').trim()

    expect(cssCode).toInclude(`.global{font-weight:700}`)
    expect(cssCode).toInclude(
      `::view-transition-old(root){animation-duration:.3s}`
    )
  })
})
