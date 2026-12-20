import { nextTestSetup } from 'e2e-utils'
import { join } from 'path'
import { cssFixturesNextConfigBase } from './css-compilation.util'

describe('CSS Support', () => {
  describe('React Lifecyce Order (production)', () => {
    describe('without lightningcss', () => {
      const { next } = nextTestSetup({
        files: join(__dirname, 'fixtures', 'transition-react'),
        nextConfig: {
          ...cssFixturesNextConfigBase,
          experimental: {
            useLightningcss: false,
          },
        },
      })

      it('should have the correct color on mount after navigation', async () => {
        let browser
        try {
          browser = await next.browser('/')

          // Navigate to other:
          await browser.waitForElementByCss('#link-other').click()
          const text = await browser.waitForElementByCss('#red-title').text()
          expect(text).toMatchInlineSnapshot(`"rgb(255, 0, 0)"`)
        } finally {
          if (browser) {
            await browser.close()
          }
        }
      })
    })

    describe('with lightningcss', () => {
      const { next } = nextTestSetup({
        files: join(__dirname, 'fixtures', 'transition-react'),
        nextConfig: {
          ...cssFixturesNextConfigBase,
          experimental: {
            useLightningcss: true,
          },
        },
      })

      it('should have the correct color on mount after navigation', async () => {
        let browser
        try {
          browser = await next.browser('/')

          // Navigate to other:
          await browser.waitForElementByCss('#link-other').click()
          const text = await browser.waitForElementByCss('#red-title').text()
          expect(text).toMatchInlineSnapshot(`"rgb(255, 0, 0)"`)
        } finally {
          if (browser) {
            await browser.close()
          }
        }
      })
    })
  })

  describe('Has CSS in computed styles in Production', () => {
    describe('without lightningcss', () => {
      const { next } = nextTestSetup({
        files: join(__dirname, 'fixtures', 'multi-page'),
        nextConfig: {
          ...cssFixturesNextConfigBase,
          experimental: {
            useLightningcss: false,
          },
        },
      })

      it('should have CSS for page', async () => {
        const browser = await next.browser('/page2')
        try {
          const currentColor = await browser.eval(
            `window.getComputedStyle(document.querySelector('.blue-text')).color`
          )
          expect(currentColor).toMatchInlineSnapshot(`"rgb(0, 0, 255)"`)
        } finally {
          await browser.close()
        }
      })

      it(`should've preloaded the CSS file and injected it in <head>`, async () => {
        const $ = await next.render$('/page2')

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

        /* ensure CSS preloaded first */
        const allPreloads = [].slice.call($('link[rel="preload"]'))
        const styleIndexes = allPreloads.flatMap((p: any, i: number) =>
          p.attribs.as === 'style' ? i : []
        )
        expect(styleIndexes).toEqual([0])
      })
    })

    describe('with lightningcss', () => {
      const { next } = nextTestSetup({
        files: join(__dirname, 'fixtures', 'multi-page'),
        nextConfig: {
          ...cssFixturesNextConfigBase,
          experimental: {
            useLightningcss: true,
          },
        },
      })

      it('should have CSS for page', async () => {
        const browser = await next.browser('/page2')
        try {
          const currentColor = await browser.eval(
            `window.getComputedStyle(document.querySelector('.blue-text')).color`
          )
          expect(currentColor).toMatchInlineSnapshot(`"rgb(0, 0, 255)"`)
        } finally {
          await browser.close()
        }
      })

      it(`should've preloaded the CSS file and injected it in <head>`, async () => {
        const $ = await next.render$('/page2')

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

        /* ensure CSS preloaded first */
        const allPreloads = [].slice.call($('link[rel="preload"]'))
        const styleIndexes = allPreloads.flatMap((p: any, i: number) =>
          p.attribs.as === 'style' ? i : []
        )
        expect(styleIndexes).toEqual([0])
      })
    })
  })
})
