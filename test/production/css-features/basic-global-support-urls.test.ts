import { nextTestSetup, type NextInstance } from 'e2e-utils'
import { join } from 'path'
import { getStylesheetContents } from './basic-global-support.util'

describe('CSS URL via `file-loader`', () => {
  describe('without lightningcss', () => {
    const { next, isTurbopack } = nextTestSetup({
      files: join(__dirname, 'fixtures', 'url-global'),
      nextConfig: {
        productionBrowserSourceMaps: true,
      },
    })

    it(`should've emitted expected files`, async () => {
      await assertUrlGlobalCss(next, false, isTurbopack)
    })
  })

  describe('with lightningcss', () => {
    const { next, isTurbopack } = nextTestSetup({
      files: join(__dirname, 'fixtures', 'url-global'),
      nextConfig: {
        productionBrowserSourceMaps: true,
        experimental: {
          useLightningcss: true,
        },
      },
    })

    it(`should've emitted expected files`, async () => {
      await assertUrlGlobalCss(next, true, isTurbopack)
    })
  })
})

describe('CSS URL via `file-loader` and asset prefix (1)', () => {
  const { next, isTurbopack } = nextTestSetup({
    files: join(__dirname, 'fixtures', 'url-global-asset-prefix-1'),
  })

  it(`should've emitted expected files`, async () => {
    const $ = await next.render$('/')

    const cssSheet = $('link[rel="stylesheet"]')
    const cssContent = await getStylesheetContents(next, cssSheet)

    if (isTurbopack) {
      expect(cssContent).toMatchInlineSnapshot(`
       [
         "/_next/static/immutable/chunks/HASH.css:
       .red-text{color:red;background-image:url(../media/dark.0-9yl04ewdb5w.svg) url(../media/dark2.0-9yl04ewdb5w.svg)}
       .blue-text{color:orange;background-image:url(../media/light.37p36_ay21lu_.svg);font-weight:bolder}
       .blue-text{color:#00f}",
       ]
      `)
    } else {
      expect(cssContent).toMatchInlineSnapshot(`
       [
         "/_next/static/css/HASH.css:
       .red-text{color:red;background-image:url(/foo/_next/static/media/dark.6b01655b.svg) url(/foo/_next/static/media/dark2.6b01655b.svg)}.blue-text{color:orange;font-weight:bolder;background-image:url(/foo/_next/static/media/light.2da1d3d6.svg);color:blue}",
       ]
      `)
    }
  })
})

describe('CSS URL via `file-loader` and asset prefix (2)', () => {
  const { next, isTurbopack } = nextTestSetup({
    files: join(__dirname, 'fixtures', 'url-global-asset-prefix-2'),
  })

  it(`should've emitted expected files`, async () => {
    const $ = await next.render$('/')

    const cssSheet = $('link[rel="stylesheet"]')
    const cssContent = await getStylesheetContents(next, cssSheet)

    if (isTurbopack) {
      expect(cssContent).toMatchInlineSnapshot(`
       [
         "/_next/static/immutable/chunks/HASH.css:
       .red-text{color:red;background-image:url(../media/dark.0-9yl04ewdb5w.svg) url(../media/dark2.0-9yl04ewdb5w.svg)}
       .blue-text{color:orange;background-image:url(../media/light.37p36_ay21lu_.svg);font-weight:bolder}
       .blue-text{color:#00f}",
       ]
      `)
    } else {
      expect(cssContent).toMatchInlineSnapshot(`
       [
         "/_next/static/css/HASH.css:
       .red-text{color:red;background-image:url(/foo/_next/static/media/dark.6b01655b.svg) url(/foo/_next/static/media/dark2.6b01655b.svg)}.blue-text{color:orange;font-weight:bolder;background-image:url(/foo/_next/static/media/light.2da1d3d6.svg);color:blue}",
       ]
      `)
    }
  })
})

async function assertUrlGlobalCss(
  next: NextInstance,
  useLightningcss: boolean,
  isTurbopack: boolean
) {
  const $ = await next.render$('/')

  const cssSheet = $('link[rel="stylesheet"]')
  const cssContent = await getStylesheetContents(next, cssSheet)

  if (isTurbopack && useLightningcss) {
    expect(cssContent).toMatchInlineSnapshot(`
     [
       "/_next/static/immutable/chunks/HASH.css:
     .red-text{color:red;background-image:url(../media/dark.0-9yl04ewdb5w.svg),url(../media/dark2.0-9yl04ewdb5w.svg)}
     .blue-text{color:orange;background-image:url(../media/light.37p36_ay21lu_.svg);font-weight:bolder}
     .blue-text{color:#00f}",
     ]
    `)
  } else if (isTurbopack && !useLightningcss) {
    expect(cssContent).toMatchInlineSnapshot(`
     [
       "/_next/static/immutable/chunks/HASH.css:
     .red-text{color:red;background-image:url(../media/dark.0-9yl04ewdb5w.svg),url(../media/dark2.0-9yl04ewdb5w.svg)}
     .blue-text{color:orange;background-image:url(../media/light.37p36_ay21lu_.svg);font-weight:bolder}
     .blue-text{color:#00f}",
     ]
    `)
  } else if (process.env.NEXT_RSPACK && useLightningcss) {
    expect(cssContent).toMatchInlineSnapshot(`
     [
       "/_next/static/css/HASH.css:
     .red-text{color:red;background-image:url(/_next/static/media/dark.6b01655b.svg),url(/_next/static/media/dark2.6b01655b.svg)}.blue-text{color:#00f;background-image:url(/_next/static/media/light.2da1d3d6.svg);font-weight:bolder}",
     ]
    `)
  } else if (useLightningcss) {
    expect(cssContent).toMatchInlineSnapshot(`
     [
       "/_next/static/css/HASH.css:
     .red-text{color:red;background-image:url(/_next/static/media/dark.6b01655b.svg),url(/_next/static/media/dark2.6b01655b.svg)}.blue-text{color:orange;background-image:url(/_next/static/media/light.2da1d3d6.svg);font-weight:bolder;color:#00f}",
     ]
    `)
  } else {
    expect(cssContent).toMatchInlineSnapshot(`
     [
       "/_next/static/css/HASH.css:
     .red-text{color:red;background-image:url(/_next/static/media/dark.6b01655b.svg),url(/_next/static/media/dark2.6b01655b.svg)}.blue-text{color:orange;font-weight:bolder;background-image:url(/_next/static/media/light.2da1d3d6.svg);color:blue}",
     ]
    `)
  }
}
