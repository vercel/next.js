import { nextTestSetup } from 'e2e-utils'
import { join } from 'path'

describe('CSS Modules Production', () => {
  describe('Basic CSS Module Support', () => {
    const { next, isTurbopack, isNextStart } = nextTestSetup({
      files: join(__dirname, 'fixtures/basic-module'),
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
        ).toMatchInlineSnapshot(`".KWKY6G_redText{color:red}"`)
      } else {
        expect(
          cssContent.replace(/\/\*.*?\*\//g, '').trim()
        ).toMatchInlineSnapshot(`".index_redText__honUV{color:red}"`)
      }
    })

    it(`should've injected the CSS on server render`, async () => {
      const $ = await next.render$('/')

      const cssPreload = $('link[rel="preload"][as="style"]')
      expect(cssPreload.length).toBe(1)
      expect(cssPreload.attr('href')).toMatch(
        /^\/_next\/static\/.*\.css(\?dpl=.*)?$/
      )

      const cssSheet = $('link[rel="stylesheet"]')
      expect(cssSheet.length).toBe(1)
      expect(cssSheet.attr('href')).toMatch(
        /^\/_next\/static\/.*\.css(\?dpl=.*)?$/
      )

      if (isTurbopack) {
        expect($('#verify-red').attr('class')).toMatchInlineSnapshot(
          `"KWKY6G_redText"`
        )
      } else {
        expect($('#verify-red').attr('class')).toMatchInlineSnapshot(
          `"index_redText__honUV"`
        )
      }
    })
  })

  describe('3rd Party CSS Module Support', () => {
    const { next, isTurbopack, isNextStart } = nextTestSetup({
      files: join(__dirname, 'fixtures/3rd-party-module'),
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
          `".KWKY6G_foo{position:relative}:is(.KWKY6G_foo .bar,.KWKY6G_foo .baz){height:100%;overflow:hidden}.KWKY6G_foo .lol{width:80%}.KWKY6G_foo>.lel{width:80%}"`
        )
      } else {
        expect(
          cssContent.replace(/\/\*.*?\*\//g, '').trim()
        ).toMatchInlineSnapshot(
          `".index_foo__6TgnK{position:relative}.index_foo__6TgnK .bar,.index_foo__6TgnK .baz{height:100%;overflow:hidden}.index_foo__6TgnK .lol,.index_foo__6TgnK>.lel{width:80%}"`
        )
      }
    })

    it(`should've injected the CSS on server render`, async () => {
      const $ = await next.render$('/')

      const cssPreload = $('link[rel="preload"][as="style"]')
      expect(cssPreload.length).toBe(1)
      expect(cssPreload.attr('href')).toMatch(
        /^\/_next\/static\/.*\.css(\?dpl=.*)?$/
      )

      const cssSheet = $('link[rel="stylesheet"]')
      expect(cssSheet.length).toBe(1)
      expect(cssSheet.attr('href')).toMatch(
        /^\/_next\/static\/.*\.css(\?dpl=.*)?$/
      )

      if (isTurbopack) {
        expect($('#verify-div').attr('class')).toMatchInlineSnapshot(
          `"KWKY6G_foo"`
        )
      } else {
        expect($('#verify-div').attr('class')).toMatchInlineSnapshot(
          `"index_foo__6TgnK"`
        )
      }
    })
  })

  describe('Has CSS Module in computed styles in Production', () => {
    const { next, isNextStart } = nextTestSetup({
      files: join(__dirname, 'fixtures/prod-module'),
    })

    if (!isNextStart) {
      it('skipped for non-start mode', () => {})
      return
    }

    it('should have compiled successfully', () => {
      expect(next.cliOutput).toMatch(/Compiled successfully/)
    })

    it('should have CSS for page', async () => {
      const browser = await next.browser('/')

      const currentColor = await browser.eval(
        `window.getComputedStyle(document.querySelector('#verify-red')).color`
      )
      expect(currentColor).toMatchInlineSnapshot(`"rgb(255, 0, 0)"`)
    })
  })
})
