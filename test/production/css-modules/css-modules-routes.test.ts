import { nextTestSetup } from 'e2e-utils'
import { join } from 'path'

describe('CSS Modules Production', () => {
  describe('Dynamic Route CSS Module Usage', () => {
    const { next, isTurbopack, isNextStart } = nextTestSetup({
      files: join(__dirname, 'fixtures/dynamic-route-module'),
    })

    if (!isNextStart) {
      it('skipped for non-start mode', () => {})
      return
    }

    it('should have compiled successfully', () => {
      expect(next.cliOutput).toMatch(/Compiled successfully/)
    })

    it('should apply styles correctly', async () => {
      const browser = await next.browser('/post-1')

      const background = await browser
        .elementByCss('#my-div')
        .getComputedCss('background-color')

      expect(background).toMatch(/rgb(a|)\(255, 0, 0/)
    })

    it(`should've emitted a single CSS file`, async () => {
      const $ = await next.render$('/post-1')

      const cssSheet = $('link[rel="stylesheet"]')
      expect(cssSheet.length).toBe(1)
      const stylesheet = cssSheet.attr('href')

      const cssContent = await next.fetch(stylesheet).then((res) => res.text())
      if (isTurbopack) {
        expect(
          cssContent.replace(/\/\*.*?\*\//g, '').trim()
        ).toMatchInlineSnapshot(`"._9fTRMq_home{background:red}"`)
      } else {
        expect(
          cssContent.replace(/\/\*.*?\*\//g, '').trim()
        ).toMatchInlineSnapshot(`"._post__home__yRmHz{background:#f00}"`)
      }
    })
  })

  describe('Catch-all Route CSS Module Usage', () => {
    const { next, isTurbopack, isNextStart } = nextTestSetup({
      files: join(__dirname, 'fixtures/catch-all-module'),
    })

    if (!isNextStart) {
      it('skipped for non-start mode', () => {})
      return
    }

    it('should have compiled successfully', () => {
      expect(next.cliOutput).toMatch(/Compiled successfully/)
    })

    it('should apply styles correctly', async () => {
      const browser = await next.browser('/post-1')

      const bg = await browser
        .elementByCss('#my-div')
        .getComputedCss('background-color')
      expect(bg).toMatch(/rgb(a|)\(255, 0, 0/)

      const fg = await browser.elementByCss('#my-div').getComputedCss('color')
      expect(fg).toMatch(/rgb(a|)\(0, 128, 0/)
    })

    it(`should've emitted a single CSS file`, async () => {
      const $ = await next.render$('/post-1')

      const cssSheet = $('link[rel="stylesheet"]')
      expect(cssSheet.length).toBe(1)
      const stylesheet = cssSheet.attr('href')

      const cssContent = await next.fetch(stylesheet).then((res) => res.text())

      if (isTurbopack) {
        expect(cssContent.replace(/\/\*.*?\*\/\n?/g, '').trim())
          .toMatchInlineSnapshot(`
         ".vy7_gG_home{background:red}
         .c9Qeqa_home{color:green}"
        `)
      } else {
        expect(
          cssContent.replace(/\/\*.*?\*\//g, '').trim()
        ).toMatchInlineSnapshot(
          `".___post__home__e4zfx{background:#f00}.__55css_home__r8Rnq{color:green}"`
        )
      }
    })
  })
})
