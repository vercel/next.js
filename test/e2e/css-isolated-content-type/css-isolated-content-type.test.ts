import { nextTestSetup } from 'e2e-utils'
import { retry } from 'next-test-utils'

// `text/css+isolated` is a Turbopack content type for CSS that is already scoped by its
// producer: it is not renamed (unlike `text/css+module`), but it is chunked like a CSS Module,
// i.e. it may be merged with stylesheets that are loaded by other pages.
//
// Each variant directory contains the same three pages. Every stylesheet is loaded by a
// different set of pages, so global CSS can't be merged into shared chunks:
//   s1: a        s2: a, b        s3: a, c        s4: b, c
// @force-gate turbopack
describe('css-isolated-content-type', () => {
  const { next, isNextDev } = nextTestSetup({
    files: __dirname,
  })

  const variants = [
    { variant: 'isolated', prefix: 'iso', base: 10, isolated: true },
    { variant: 'global', prefix: 'glob', base: 20, isolated: false },
    // Only the exact content type opts in.
    { variant: 'near-miss', prefix: 'near', base: 30, isolated: false },
  ]
  const pages = { a: [1, 2, 3], b: [2, 4], c: [3, 4] }

  async function getStylesheets(pathname: string) {
    const $ = await next.render$(pathname)
    const hrefs = $('link[rel="stylesheet"]')
      .toArray()
      .map((el) => $(el).attr('href'))
      .filter((href): href is string => !!href && href.includes('.css'))
    return Promise.all(
      hrefs.map(async (href) => {
        const res = await next.fetch(href)
        expect(res.status).toBe(200)
        return res.text()
      })
    )
  }

  describe.each(variants)('$variant', ({ variant, prefix, base, isolated }) => {
    it.each(Object.entries(pages))(
      'applies the styles on page %s',
      async (page, sheets) => {
        const browser = await next.browser(`/${variant}/${page}`)
        for (const s of sheets) {
          await retry(async () => {
            expect(
              await browser.elementById(`s${s}`).getComputedCss('color')
            ).toBe(`rgb(${base}, ${s}, 0)`)
          })
        }
      }
    )

    // CSS is only emitted as linked stylesheets and grouped into shared chunks in production
    // builds.
    if (!isNextDev) {
      it('keeps class names unchanged', async () => {
        const css = (await getStylesheets(`/${variant}/a`)).join('\n')
        for (const s of pages.a) {
          expect(css).toContain(`.${prefix}_s${s}_7f3a{`)
        }
      })

      it(
        isolated
          ? 'merges stylesheets that are loaded by different pages'
          : 'does not merge stylesheets that are loaded by different pages',
        async () => {
          const stylesheets = await getStylesheets(`/${variant}/a`)
          const containing = (s: number) =>
            stylesheets.findIndex((css) =>
              css.includes(`.${prefix}_s${s}_7f3a{`)
            )
          const indices = new Set(pages.a.map(containing))
          expect(indices.has(-1)).toBe(false)
          if (isolated) {
            expect(indices.size).toBeLessThan(pages.a.length)
          } else {
            expect(indices.size).toBe(pages.a.length)
          }
        }
      )
    }
  })

  it('applies isolated styles in the App Router', async () => {
    const browser = await next.browser('/app-isolated')
    await retry(async () => {
      expect(await browser.elementById('app').getComputedCss('color')).toBe(
        'rgb(40, 1, 0)'
      )
    })
    const $ = await next.render$('/app-isolated')
    expect($('#app').attr('class')).toBe('app_iso_7f3a')
  })
})
