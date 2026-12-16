import { nextTestSetup } from 'e2e-utils'
import { join } from 'path'

describe('CSS Modules Production', () => {
  describe('CSS Module Composes Usage (Basic)', () => {
    const { next, isTurbopack, isNextStart } = nextTestSetup({
      files: join(__dirname, 'fixtures/composes-basic'),
    })

    if (!isNextStart) {
      it('skipped for non-start mode', () => {})
      return
    }

    it('should have compiled successfully', () => {
      expect(next.cliOutput).toMatch(/Compiled successfully/)
    })

    it(`should've emitted a single CSS file`, async () => {
      const $ = await next.render$('/')

      const cssSheet = $('link[rel="stylesheet"]')
      expect(cssSheet.length).toBe(1)
      const stylesheet = cssSheet.attr('href')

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

  // Disabled with Turbopack because `composes` from `.css` files in `.module.css` files is not supported.
  ;(process.env.IS_TURBOPACK_TEST ? describe.skip : describe)(
    'CSS Module Composes Usage (External)',
    () => {
      const { next, isTurbopack, isNextStart } = nextTestSetup({
        files: join(__dirname, 'fixtures/composes-external'),
      })

      if (!isNextStart) {
        it('skipped for non-start mode', () => {})
        return
      }

      it(`should've emitted a single CSS file`, async () => {
        const $ = await next.render$('/')

        const cssSheet = $('link[rel="stylesheet"]')
        expect(cssSheet.length).toBe(1)
        const stylesheet = cssSheet.attr('href')

        const cssContent = await next
          .fetch(stylesheet)
          .then((res) => res.text())

        if (isTurbopack) {
          expect(
            cssContent.replace(/\/\*.*?\*\//g, '').trim()
          ).toMatchInlineSnapshot(
            `".other_className__eZV4M{background:red;color:#ff0}.index_subClass__eDzaW{background:blue}"`
          )
        } else {
          expect(
            cssContent.replace(/\/\*.*?\*\//g, '').trim()
          ).toMatchInlineSnapshot(
            `".other_className__eZV4M{background:red;color:yellow}.index_subClass__eDzaW{background:blue}"`
          )
        }
      })
    }
  )

  describe('cssmodules-pure-no-check usage', () => {
    const { next, isNextStart } = nextTestSetup({
      files: join(__dirname, 'fixtures/cssmodules-pure-no-check'),
    })

    if (!isNextStart) {
      it('skipped for non-start mode', () => {})
      return
    }

    it('should have compiled successfully', () => {
      expect(next.cliOutput).toMatch(/Compiled successfully/)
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
})
