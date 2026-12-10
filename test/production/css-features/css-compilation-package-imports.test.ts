import { nextTestSetup } from 'e2e-utils'
import { join } from 'path'
import { cssFixturesNextConfigBase } from './css-compilation.util'

describe('CSS Support', () => {
  describe('Good CSS Import from node_modules', () => {
    describe('without lightningcss', () => {
      const { next } = nextTestSetup({
        files: join(__dirname, 'fixtures', 'npm-import'),
        nextConfig: {
          ...cssFixturesNextConfigBase,
          experimental: {
            useLightningcss: false,
          },
        },
        dependencies: {
          nprogress: '0.2.0',
        },
      })

      it(`should've emitted a single CSS file`, async () => {
        const $ = await next.render$('/')

        const cssSheet = $('link[rel="stylesheet"]')
        expect(cssSheet.length).toBe(1)

        const stylesheet = cssSheet.attr('href')!

        const cssContent = (
          await next.fetch(stylesheet).then((res) => res.text())
        )
          .replace(/\/\*.*?\*\/\n?/g, '')
          .trim()

        expect(cssContent.replace(/\/\*.*?\*\/\n?/g, '').trim()).toMatch(
          /nprogress/
        )
      })
    })

    describe('with lightningcss', () => {
      const { next } = nextTestSetup({
        files: join(__dirname, 'fixtures', 'npm-import'),
        nextConfig: {
          ...cssFixturesNextConfigBase,
          experimental: {
            useLightningcss: true,
          },
        },
        dependencies: {
          nprogress: '0.2.0',
        },
      })

      it(`should've emitted a single CSS file`, async () => {
        const $ = await next.render$('/')

        const cssSheet = $('link[rel="stylesheet"]')
        expect(cssSheet.length).toBe(1)

        const stylesheet = cssSheet.attr('href')!

        const cssContent = (
          await next.fetch(stylesheet).then((res) => res.text())
        )
          .replace(/\/\*.*?\*\/\n?/g, '')
          .trim()

        expect(cssContent.replace(/\/\*.*?\*\/\n?/g, '').trim()).toMatch(
          /nprogress/
        )
      })
    })
  })

  describe('Good Nested CSS Import from node_modules', () => {
    describe('without lightningcss', () => {
      const useLightningcss = false
      const { next, isTurbopack } = nextTestSetup({
        files: join(__dirname, 'fixtures', 'npm-import-nested'),
        nextConfig: {
          ...cssFixturesNextConfigBase,
          experimental: {
            useLightningcss: false,
          },
        },
      })

      it(`should've emitted a single CSS file`, async () => {
        const $ = await next.render$('/')

        const cssSheet = $('link[rel="stylesheet"]')
        expect(cssSheet.length).toBe(1)

        const stylesheet = cssSheet.attr('href')!

        const cssContent = (
          await next.fetch(stylesheet).then((res) => res.text())
        )
          .replace(/\/\*.*?\*\/\n?/g, '')
          .trim()

        if (isTurbopack && useLightningcss) {
          expect(cssContent.replace(/\/\*.*?\*\/\n?/g, '').trim())
            .toMatchInlineSnapshot(`
                 ".other{color:#00f}
                 .test{color:red}"
                `)
        } else if (isTurbopack && !useLightningcss) {
          expect(cssContent.replace(/\/\*.*?\*\/\n?/g, '').trim())
            .toMatchInlineSnapshot(`
                 ".other{color:#00f}
                 .test{color:red}"
                `)
        } else if (useLightningcss) {
          expect(
            cssContent.replace(/\/\*.*?\*\/\n?/g, '').trim()
          ).toMatchInlineSnapshot(`".other{color:#00f}.test{color:red}"`)
        } else {
          expect(
            cssContent.replace(/\/\*.*?\*\/\n?/g, '').trim()
          ).toMatchInlineSnapshot(`".other{color:blue}.test{color:red}"`)
        }
      })
    })

    describe('with lightningcss', () => {
      const useLightningcss = true
      const { next, isTurbopack } = nextTestSetup({
        files: join(__dirname, 'fixtures', 'npm-import-nested'),
        nextConfig: {
          ...cssFixturesNextConfigBase,
          experimental: {
            useLightningcss: true,
          },
        },
      })

      it(`should've emitted a single CSS file`, async () => {
        const $ = await next.render$('/')

        const cssSheet = $('link[rel="stylesheet"]')
        expect(cssSheet.length).toBe(1)

        const stylesheet = cssSheet.attr('href')!

        const cssContent = (
          await next.fetch(stylesheet).then((res) => res.text())
        )
          .replace(/\/\*.*?\*\/\n?/g, '')
          .trim()

        if (isTurbopack && useLightningcss) {
          expect(cssContent.replace(/\/\*.*?\*\/\n?/g, '').trim())
            .toMatchInlineSnapshot(`
                 ".other{color:#00f}
                 .test{color:red}"
                `)
        } else if (isTurbopack && !useLightningcss) {
          expect(cssContent.replace(/\/\*.*?\*\/\n?/g, '').trim())
            .toMatchInlineSnapshot(`
                 ".other{color:#00f}
                 .test{color:red}"
                `)
        } else if (useLightningcss) {
          expect(
            cssContent.replace(/\/\*.*?\*\/\n?/g, '').trim()
          ).toMatchInlineSnapshot(`".other{color:#00f}.test{color:red}"`)
        } else {
          expect(
            cssContent.replace(/\/\*.*?\*\/\n?/g, '').trim()
          ).toMatchInlineSnapshot(`".other{color:blue}.test{color:red}"`)
        }
      })
    })
  })
})
