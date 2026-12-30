/* eslint-env jest */

import { nextTestSetup } from 'e2e-utils'
import { join } from 'path'

describe('Valid CSS Module Usage from within node_modules', () => {
  const { next, isTurbopack } = nextTestSetup({
    files: join(__dirname, 'fixtures', 'nm-module'),
  })

  it(`should've prerendered with relevant data`, async () => {
    const $ = await next.render$('/')

    const cssPreload = $('#nm-div')
    if (isTurbopack) {
      expect(cssPreload.text()).toMatchInlineSnapshot(
        `"{"message":"Why hello there","default":{"message":"Why hello there"}} {"redText":"PIKFPa_redText","default":{"redText":"PIKFPa_redText"}}"`
      )
    } else {
      expect(cssPreload.text()).toMatchInlineSnapshot(
        `"{"message":"Why hello there"} {"redText":"example_redText__0ctGB"}"`
      )
    }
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
      ).toMatchInlineSnapshot(`".PIKFPa_redText{color:red}"`)
    } else {
      expect(
        cssContent.replace(/\/\*.*?\*\//g, '').trim()
      ).toMatchInlineSnapshot(`".example_redText__0ctGB{color:red}"`)
    }
  })
})

// Disabled with Turbopack because `composes` from `.css` files in `.module.css` files is not supported.
;(process.env.IS_TURBOPACK_TEST ? describe.skip : describe)(
  'Valid Nested CSS Module Usage from within node_modules',
  () => {
    const { next } = nextTestSetup({
      files: join(__dirname, 'fixtures', 'nm-module-nested'),
    })

    it(`should've prerendered with relevant data`, async () => {
      const $ = await next.render$('/')

      const cssPreload = $('#nm-div')
      expect(cssPreload.text()).toMatchInlineSnapshot(
        `"{"message":"Why hello there"} {"subClass":"example_subClass__m6Tyy other_className__OA8dV"}"`
      )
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
        `".other2_other2__dYPgz{color:red}.other3_other3__7hgUE{color:violet}.other_className__OA8dV{background:red;color:yellow}.example_subClass__m6Tyy{background:blue}"`
      )
    })
  }
)
